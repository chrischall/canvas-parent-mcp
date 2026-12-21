import { constants as fsConstants } from 'fs';
import { lstat, open, rm, stat } from 'fs/promises';
import { createSessionCache, onCacheWriteFailure } from './session-cache.js';
import { dirname, isAbsolute, join, resolve } from 'path';
import { homedir } from 'os';
import {
  assertNotEdgeBlocked, assertPathWithinRoots, cancellableSleep, createOAuth2Refresher, createThrottle, EdgeBlockedError,
  expandPath, parseContentDispositionFilename, parseLinkHeader, parseRetryAfterMs, RateLimitedError, readEnvVar,
  type Throttle,
} from '@chrischall/mcp-utils';
import { CookieSessionManager } from '@chrischall/mcp-utils/session';
import { BLOB_MAX_OBJECT_BYTES } from '@chrischall/mcp-utils/export';
import type { Account, OAuthAccount, SessionAccount } from './config.js';
import { sessionLogin as defaultSessionLogin, withBodyPreview } from './session-login.js';
import { requestSignal } from './signal.js';

// Re-export the fleet-shared RFC 5988 Link parser so existing importers
// (`tests/client.test.ts`, and any sibling that pulled it from here) keep
// working unchanged. `@chrischall/mcp-utils`'s `parseLinkHeader` uses the
// identical regex and skips malformed entries the same way.
export { parseLinkHeader };

export type SessionLoginFn = typeof defaultSessionLogin;

export interface RequestOpts {
  method?: 'GET' | 'POST';
  body?: BodyInit;
  headers?: Record<string, string>;
  responseType?: 'json' | 'text';
}

export interface PaginatedOpts extends RequestOpts {
  perPage?: number;
  maxPages?: number;
}

const DEFAULT_PER_PAGE = 100;
const DEFAULT_MAX_PAGES = 50;

/**
 * Light pacing between request starts. Canvas meters each token with a leaky
 * bucket (`X-Rate-Limit-Remaining`) and charges parallel requests extra, so a
 * burst of reads (a paginated list, several tools at once) is spaced rather
 * than fired together.
 */
export const DEFAULT_MIN_INTERVAL_MS = 250;
/** Retries after Canvas says the bucket is empty. Bounded so a call still finishes promptly. */
export const MAX_RATE_LIMIT_RETRIES = 2;
/** Longest single wait before a retry, whatever `Retry-After` asks for. */
export const MAX_RATE_LIMIT_WAIT_MS = 5_000;
/** Wait before retry N (1-based) is N times this when Canvas sends no `Retry-After`. */
const RATE_LIMIT_BACKOFF_MS = 1_000;

/**
 * A download's whole-transfer ceiling. Longer than the 30s API timeout because
 * course files include lecture videos; the tool call's own cancellation still
 * stops it sooner when the client gives up.
 */
export const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
/** Largest file canvas_download_file writes. The body is streamed, so this bounds disk, not memory. */
export const MAX_DOWNLOAD_BYTES = 1024 ** 3;
/**
 * Largest file {@link CanvasClient.fetchFile} reads into memory: the mcp-host
 * blob store's per-object limit (100 MiB). A hosted download is buffered whole
 * so it can be PUT to the store as a link, so this bounds memory as well.
 */
export const MAX_FETCH_FILE_BYTES = BLOB_MAX_OBJECT_BYTES;

/**
 * The session shape the {@link CookieSessionManager} mints and replays for us.
 * Canvas spans three auth modes (token / oauth / session-cookie), so rather than
 * a bare `cookieHeader` we carry the ready-to-attach auth `headers` plus, for
 * oauth, the absolute access-token expiry. The manager owns *when* `login` runs
 * (lazy first call + reactive re-login on a flagged 401); the proactive-refresh
 * nuance oauth needs (re-mint 60s before expiry) lives here, in the client's
 * `authState()` guard, because the manager's expiry detection is response-driven
 * and has no proactive-window concept.
 */
interface CanvasAuth {
  headers: Record<string, string>;
  /** Absolute oauth access-token expiry (epoch ms); undefined for token/session. */
  accessTokenExpiresAt?: number;
}

export class CanvasClient {
  private account: Account;
  private sessionLoginFn: SessionLoginFn;
  /**
   * fetchproxy lift. Called on the first login AND on every renewal, which is
   * what keeps the path alive once the browser cookie lapses.
   */
  private refreshSession: (() => Promise<string>) | null;
  /** Explicit download root; when unset, resolved per call (see {@link downloadRoot}). */
  private outputDir: string | undefined;
  private maxDownloadBytes: number;
  private auth: CookieSessionManager<CanvasAuth>;
  /** Lazily-built shared refresh_token exchanger (oauth mode only). */
  private oauthRefresh: ReturnType<typeof createOAuth2Refresher> | null = null;
  /** Spaces every outbound request start (retries and 401 replays included). */
  private throttle: Throttle;
  private sleep: (ms: number) => Promise<void>;

  /**
   * `refreshSession` is the fetchproxy escape hatch: when set, it REPLACES
   * `sessionLogin()` as the way this client mints a session cookie. It is
   * called lazily on the first request and again on every 401, so a lapsed
   * browser cookie recovers by re-reading the tab instead of dead-ending.
   *
   * It must re-read the browser each time rather than return a captured
   * value — that capture-once shape is precisely what made a 401 terminal
   * here, with a restart the only cure.
   */
  constructor(
    account: Account,
    opts: {
      sessionLogin?: SessionLoginFn;
      refreshSession?: () => Promise<string>;
      /** Directory downloads are confined to (default: CANVAS_OUTPUT_DIR, else ~/Downloads). */
      outputDir?: string;
      /** Largest download accepted (default {@link MAX_DOWNLOAD_BYTES}). */
      maxDownloadBytes?: number;
      /** Minimum spacing between request starts (default {@link DEFAULT_MIN_INTERVAL_MS}). */
      minIntervalMs?: number;
      /** Wait used between rate-limit retries — injectable for tests. */
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.throttle = createThrottle({ minIntervalMs: opts.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS });
    this.sleep = (ms) => cancellableSleep(ms, opts.sleep);
    this.account = account;
    this.outputDir = opts.outputDir;
    this.maxDownloadBytes = opts.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES;
    this.sessionLoginFn = opts.sessionLogin ?? defaultSessionLogin;
    this.refreshSession = opts.refreshSession ?? null;
    this.auth = new CookieSessionManager<CanvasAuth>({
      login: () => this.login(),
      // Reactive expiry: only a 401 in a mode that can re-mint warrants a
      // replay. token mode still can't (no refresh path), and a session
      // account with neither a lift nor credentials still can't — those 401s
      // fall through as a Response and `mapStatus` turns them into a
      // TokenExpiredError.
      isExpired: (res) => res.status === 401 && this.canReauth(),
      persistence:
        createSessionCache(account, { browserBacked: this.refreshSession !== null }) ?? undefined,
      onPersistError: onCacheWriteFailure,
    });
  }

  /** Account metadata (no secrets) — useful for diagnostics. */
  describe(): { name: string; baseUrl: string; mode: 'token' | 'oauth' | 'session' } {
    return { name: this.account.name, baseUrl: this.account.baseUrl, mode: this.account.mode };
  }

  async request<T>(path: string, opts: RequestOpts = {}): Promise<T> {
    const res = await this.doRawRequest(path, opts);
    const text = await res.text();
    if (opts.responseType === 'text') return text as T;
    return (parseJsonBody<T>(text) ?? null) as T;
  }

  async requestPaginated<T>(path: string, opts: PaginatedOpts = {}): Promise<T[]> {
    const perPage = opts.perPage ?? DEFAULT_PER_PAGE;
    const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
    let url = injectPerPage(path, perPage);
    const out: T[] = [];
    for (let page = 0; page < maxPages; page++) {
      const res = await this.doRawRequest(url, opts);
      const text = await res.text();
      const parsed = parseJsonBody<T[]>(text) ?? [];
      for (const item of parsed) out.push(item);
      const linkHeader = res.headers.get('link');
      const next = linkHeader ? parseLinkHeader(linkHeader).next : undefined;
      if (!next) break;
      url = this.pinPaginationUrl(next);
    }
    return out;
  }

  /**
   * The Link header is upstream-controlled, and the next hop carries the
   * parent's credential (Bearer token or session cookies). Only follow it on
   * the configured Canvas origin over https; anything else is refused rather
   * than fetched — a truncated list reported as complete would mislead too.
   */
  private pinPaginationUrl(next: string): string {
    const base = new URL(this.account.baseUrl);
    let parsed: URL;
    try { parsed = new URL(next, base); } catch { throw new PaginationOriginError(base.origin); }
    if (parsed.protocol !== 'https:' || parsed.origin !== base.origin || parsed.username || parsed.password) {
      throw new PaginationOriginError(base.origin);
    }
    return parsed.href;
  }

  /**
   * Download a Canvas file to disk.
   *
   * Both inputs arrive from tool arguments, which a prompt injection in
   * classmate/teacher-authored Canvas content can steer, so both are pinned
   * BEFORE any credential is attached:
   *  - `path` must resolve to the configured Canvas origin (https, same host —
   *    the `https://canvas@evil/` userinfo trick parses to a foreign host and is
   *    refused) and name a `/files/<id>` resource. Only the initial request is
   *    pinned: Canvas legitimately redirects to its file store, and fetch
   *    strips Authorization/Cookie on a cross-origin redirect.
   *  - `destinationPath` must lie inside the download root (see
   *    {@link downloadRoot}), checked through symlinks; a relative path is
   *    resolved against that root.
   *
   * The body is streamed to disk (never buffered whole) and capped at
   * `maxDownloadBytes`; a transfer that fails or overruns part-way leaves no
   * partial file behind.
   */
  async download(
    path: string, destinationPath: string,
    opts: { overwrite?: boolean } = {},
  ): Promise<{ path: string; bytes: number; contentType: string }> {
    const url = this.pinDownloadUrl(path);
    const dest = this.confineDestination(destinationPath);

    // lstat, not stat: a symlink at the final component is refused outright
    // rather than judged by whatever it points at.
    let destStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try { destStat = await lstat(dest); } catch { /* not present, ok */ }
    if (destStat?.isSymbolicLink()) throw new InvalidPathError(destinationPath, 'is a symlink');
    if (destStat?.isDirectory()) throw new InvalidPathError(destinationPath);
    if (destStat && !opts.overwrite) throw new FileExistsError(destinationPath);

    const parent = dirname(dest);
    try { await stat(parent); } catch { throw new ParentDirectoryMissingError(parent); }

    const res = await this.openDownload(url, path, this.maxDownloadBytes);
    const bytes = await writeConfined(
      dest, destinationPath, res.body, opts.overwrite === true, this.maxDownloadBytes,
    );
    return {
      path: dest,
      bytes,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
    };
  }

  /**
   * Fetch a Canvas file into memory, for delivery to a caller that shares no
   * filesystem with this server (hosted): the bytes go to the blob store as a
   * signed link, or inline when small. The URL is pinned exactly as
   * {@link download} pins it, the transfer gets {@link DOWNLOAD_TIMEOUT_MS},
   * and the body is capped at `maxBytes` (default {@link MAX_FETCH_FILE_BYTES},
   * never above the client's `maxDownloadBytes`) — a declared oversize body is
   * refused before it is read.
   */
  async fetchFile(
    path: string, opts: { maxBytes?: number } = {},
  ): Promise<{ bytes: Uint8Array; contentType: string; fileName: string }> {
    const url = this.pinDownloadUrl(path);
    const cap = Math.min(opts.maxBytes ?? MAX_FETCH_FILE_BYTES, this.maxDownloadBytes);
    const res = await this.openDownload(url, path, cap);
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        total += chunk.byteLength;
        if (total > cap) throw new DownloadTooLargeError(cap);
        chunks.push(chunk);
      }
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
    return {
      bytes,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      fileName: dispositionFileName(res.headers.get('content-disposition')) ?? fallbackFileName(url),
    };
  }

  /**
   * GET a pinned file URL with the download timeout and map a failure. Shared
   * by {@link download} and {@link fetchFile}; a declared Content-Length over
   * `maxBytes` is refused before the body is read.
   */
  private async openDownload(url: string, path: string, maxBytes: number): Promise<Response> {
    const res = await this.authedFetch(url, {}, DOWNLOAD_TIMEOUT_MS);
    await throwIfEdgeBlocked(res, 'GET', path);
    if (res.status === 401) throw this.expiredError();
    // A file URL's `verifier` query param is a bearer-like capability for that
    // file; keep it out of an error the model and transcript will see.
    if (res.status === 404) throw new Error(`Canvas download 404 for ${redactPath(path)}`);
    if (!res.ok) throw new Error(`Canvas download ${res.status} for ${redactPath(path)}`);
    if (Number(res.headers.get('content-length')) > maxBytes) {
      await res.body?.cancel();
      throw new DownloadTooLargeError(maxBytes);
    }
    return res;
  }

  /**
   * The directory downloads are confined to: the constructor's `outputDir`,
   * else `CANVAS_OUTPUT_DIR`, else `~/Downloads`. Read per call so an env
   * change needs no client rebuild.
   */
  downloadRoot(): string {
    return expandPath(this.outputDir ?? readEnvVar('CANVAS_OUTPUT_DIR') ?? join(homedir(), 'Downloads'));
  }

  private confineDestination(destinationPath: string): string {
    const root = this.downloadRoot();
    // `~` expands to home; any other relative path is anchored at the root
    // (not the process cwd, which for a desktop-launched server is often `/`).
    const candidate = destinationPath.startsWith('~') || isAbsolute(destinationPath)
      ? expandPath(destinationPath)
      : resolve(root, destinationPath);
    try {
      assertPathWithinRoots(candidate, [root]);
    } catch {
      throw new DownloadDestinationRejectedError(destinationPath, root);
    }
    return candidate;
  }

  private pinDownloadUrl(path: string): string {
    const raw = /^[a-z][a-z0-9+.-]*:/i.test(path) ? path : `${this.account.baseUrl}${path}`;
    let parsed: URL;
    try { parsed = new URL(raw); } catch { throw new DownloadUrlRejectedError(path, 'not a valid URL'); }
    const origin = new URL(this.account.baseUrl).origin;
    if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) {
      throw new DownloadUrlRejectedError(path, `must be an https URL on ${origin}`);
    }
    if (!/\/files\/[^/]+/.test(parsed.pathname)) {
      throw new DownloadUrlRejectedError(path, 'must name a Canvas file (a /files/<id> path)');
    }
    return parsed.href;
  }

  private async doRawRequest(path: string, opts: RequestOpts): Promise<Response> {
    const url = /^https?:\/\//i.test(path) ? path : `${this.account.baseUrl}${path}`;
    const accept = opts.responseType === 'text'
      ? 'text/html, text/plain, */*'
      : 'application/json+canvas-string-ids, application/json';
    const init: RequestInit = {
      method: opts.method ?? 'GET',
      headers: { Accept: accept, ...(opts.headers ?? {}) },
      body: opts.body,
    };
    let res = await this.authedFetch(url, init);
    // Canvas reports an empty rate-limit bucket as 403 "Rate Limit Exceeded"
    // (sometimes 429). Wait and retry a bounded number of times; any other
    // 403 is a real refusal and falls through untouched. Checked before the
    // edge-block test, which would otherwise read the plain-text 403 as a
    // refusal page.
    for (let attempt = 1; await isRateLimited(res); attempt++) {
      if (attempt > MAX_RATE_LIMIT_RETRIES) {
        const seconds = Number(res.headers.get('retry-after') ?? Number.NaN);
        throw new RateLimitedError('Canvas', Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined);
      }
      await res.body?.cancel();
      await this.sleep(parseRetryAfterMs(res.headers.get('retry-after'), {
        defaultMs: RATE_LIMIT_BACKOFF_MS * attempt,
        capMs: MAX_RATE_LIMIT_WAIT_MS,
      }));
      res = await this.authedFetch(url, init);
    }

    // A CDN/WAF refusal page is not Canvas judging the credential: say so
    // before the status mapping below calls a 401 an expired token (or a 503
    // challenge "unreachable") — chrischall/mcp-host#1015.
    await throwIfEdgeBlocked(res, opts.method ?? 'GET', path);
    if (res.status === 401) throw this.expiredError();
    // Query strings stay out of the message: a pagination `next` URL can carry
    // cursors and, on file URLs, a `verifier` capability.
    if (res.status === 404) throw new Error(`Canvas 404 ${redactPath(path)}`);
    if (res.status >= 500) throw new CanvasUnreachableError(res.status);
    if (!res.ok) throw withBodyPreview(new Error(`Canvas ${res.status} ${res.statusText} for ${redactPath(path)}`), await res.text());
    return res;
  }

  /**
   * Fetch with auth headers attached, routed through the shared
   * {@link CookieSessionManager}: it single-flights the initial login, and on a
   * 401 that {@link canReauth} permits, re-mints the credential and replays the
   * request EXACTLY once. token mode and fetchproxy-session 401s aren't flagged
   * as expired, so they pass straight back as a 401 Response — the request/
   * download callers map that to a {@link TokenExpiredError}. Used by both API
   * requests and file downloads.
   */
  private async authedFetch(url: string, init: RequestInit, timeoutMs?: number): Promise<Response> {
    this.proactivelyExpire();
    return this.auth.withSession(async (state) =>
      this.throttle(() =>
        fetch(url, {
          ...init,
          headers: { ...state.headers, ...(init.headers as Record<string, string> | undefined) },
          // Fresh per attempt, so a 401 replay gets its own full timeout.
          signal: requestSignal(timeoutMs),
        }),
      ),
    );
  }

  /**
   * oauth's proactive refresh: the manager only re-logs-in reactively (on a
   * flagged 401), but Canvas oauth tokens should be re-minted 60s *before*
   * expiry (the 60s skew is baked into `accessTokenExpiresAt`). When the live
   * access token is inside that window we invalidate the manager so the next
   * `ensure()` (inside `withSession`) mints a fresh one. No-op for token/session
   * (no `accessTokenExpiresAt`) and before the first login (no current session).
   */
  private proactivelyExpire(): void {
    const state = this.auth.current;
    if (
      state?.accessTokenExpiresAt !== undefined &&
      Date.now() >= state.accessTokenExpiresAt
    ) {
      this.auth.invalidate();
    }
  }

  /**
   * The error for a 401 that survived any re-auth. On the fetchproxy path the
   * session came from the browser and the user never set CANVAS_USERNAME /
   * CANVAS_PASSWORD, so the message must point at the browser instead.
   */
  private expiredError(): TokenExpiredError {
    return new TokenExpiredError(this.account.mode, undefined, { browser: this.refreshSession !== null });
  }

  /** Whether a 401 in the current mode can be recovered by re-running login(). */
  private canReauth(): boolean {
    const acct = this.account;
    if (acct.mode === 'oauth') return true;
    // session: either a browser lift (fetchproxy) or real form credentials
    // can re-mint. The lift is the fetchproxy path's re-auth — before it
    // existed, that path synthesized empty username/password and a captured
    // cookie, so its 401 was terminal and only a restart recovered.
    if (acct.mode === 'session') return !!this.refreshSession || (!!acct.username && !!acct.password);
    return false; // token mode: no refresh path.
  }

  /** Mint the auth credential for the current mode. Invoked by the manager. */
  private async login(): Promise<CanvasAuth> {
    const acct = this.account;
    if (acct.mode === 'token') {
      return { headers: { Authorization: `Bearer ${acct.token}` } };
    }
    if (acct.mode === 'session') {
      // fetchproxy path: re-read the browser instead of posting a form login.
      // Runs on every mint, not just the first, so an expiry renews.
      if (this.refreshSession !== null) {
        return { headers: { Cookie: await this.refreshSession() } };
      }
      return { headers: { Cookie: await this.mintSessionCookie(acct) } };
    }
    return this.refreshAccessToken(acct);
  }

  private async mintSessionCookie(acct: SessionAccount): Promise<string> {
    const result = await this.sessionLoginFn({
      baseUrl: acct.baseUrl,
      username: acct.username,
      password: acct.password,
    });
    return result.cookie;
  }

  /**
   * Exchange the refresh token for a fresh access token via the fleet-shared
   * `createOAuth2Refresher` (which owns the form-encoded POST, the single-
   * in-flight guard, and the redact-then-truncate sanitizing of upstream error
   * bodies — so if Canvas's /login/oauth2/token error echoes the client_secret
   * or refresh_token, it never reaches the client-facing error). Canvas-specific
   * bits stay here: the TokenExpiredError('oauth') wrapper and the 60s
   * proactive-expiry skew baked into `accessTokenExpiresAt`.
   */
  private async refreshAccessToken(acct: OAuthAccount): Promise<CanvasAuth> {
    this.oauthRefresh ??= createOAuth2Refresher({
      endpoint: `${acct.baseUrl}/login/oauth2/token`,
      refreshToken: acct.refreshToken,
      params: { client_id: acct.clientId, client_secret: acct.clientSecret },
      fetchImpl: (input, init) => fetch(input, { ...init, signal: requestSignal() }),
    });
    let accessToken: string;
    let expiresIn: number;
    try {
      const result = await this.oauthRefresh();
      accessToken = result.accessToken;
      expiresIn = result.expiresIn ?? 3600;
    } catch (e) {
      // A CDN/WAF refused the token POST: nothing judged the OAuth credentials,
      // so pass the block through untouched (the healthcheck reports it as
      // `edge_blocked`) rather than blaming CANVAS_CLIENT_ID et al.
      if (e instanceof EdgeBlockedError) throw e;
      // Otherwise the refresher throws Error (McpToolError) with a pre-redacted,
      // pre-truncated message — safe to embed as the TokenExpiredError detail.
      throw new TokenExpiredError('oauth', (e as Error).message);
    }
    return {
      headers: { Authorization: `Bearer ${accessToken}` },
      accessTokenExpiresAt: Date.now() + (expiresIn - 60) * 1000,
    };
  }
}

/**
 * The filename a Content-Disposition header advertises — RFC 5987 `filename*`
 * first, then `filename` — reduced to its last path segment (the name is
 * upstream-controlled and only ever used as a display/key name, never a path).
 */
function dispositionFileName(header: string | null): string | undefined {
  const base = parseContentDispositionFilename(header)?.trim().split(/[\\/]/).pop();
  return base ? base : undefined;
}

/** `canvas-file-<id>` from a `/files/<id>` URL, for a response that names no file. */
function fallbackFileName(url: string): string {
  return `canvas-file-${/\/files\/([^/?#]+)/.exec(new URL(url).pathname)![1]}`;
}

/** Strip Canvas's `while(1);` XSSI prefix and JSON-parse. Returns null for empty body. */
function parseJsonBody<T>(text: string): T | null {
  if (!text) return null;
  const stripped = text.replace(/^while\(1\);/, '');
  return JSON.parse(stripped) as T;
}

/**
 * Throw {@link EdgeBlockedError} when a non-OK response is a CDN/WAF refusal
 * page rather than Canvas's own answer. The body is read from a clone so the
 * caller's copy stays readable for its own error mapping; a JSON body is never
 * a refusal page, so it is not read at all.
 */
async function throwIfEdgeBlocked(res: Response, method: string, path: string): Promise<void> {
  if (res.ok) return;
  let body = '';
  if (!/json/i.test(res.headers.get('content-type') ?? '')) {
    try { body = await res.clone().text(); } catch { /* unreadable: judge on headers alone */ }
  }
  assertNotEdgeBlocked({ status: res.status, body, headers: res.headers }, { service: 'Canvas', method, path: redactPath(path) });
}

/**
 * Whether a response is Canvas saying the rate-limit bucket is empty: a 429,
 * or a 403 whose body reads "Rate Limit Exceeded" or whose
 * `X-Rate-Limit-Remaining` is at or below zero. Canvas sends that header on
 * every response, so an ordinary 403 (a permission refusal) carries a positive
 * value and is not matched.
 */
async function isRateLimited(res: Response): Promise<boolean> {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  const remaining = Number.parseFloat(res.headers.get('x-rate-limit-remaining') ?? '');
  if (Number.isFinite(remaining) && remaining <= 0) return true;
  return /rate limit exceeded/i.test(await res.clone().text());
}

/** A request target without its query string (a pagination URL can carry ids/cursors, a file URL its verifier). */
function redactPath(pathOrUrl: string): string {
  return pathOrUrl.split('?')[0];
}

/** Inject ?per_page=N into a path, preserving existing query. No-op if already set. */
function injectPerPage(pathOrUrl: string, perPage: number): string {
  if (/[?&]per_page=/.test(pathOrUrl)) return pathOrUrl;
  const sep = pathOrUrl.includes('?') ? '&' : '?';
  return `${pathOrUrl}${sep}per_page=${perPage}`;
}

export class TokenExpiredError extends Error {
  /**
   * `opts.browser`: the session was lifted from the user's signed-in browser
   * tab (the fetchproxy path), not minted from CANVAS_USERNAME/PASSWORD.
   */
  constructor(
    public mode: 'token' | 'oauth' | 'session',
    public detail?: string,
    opts: { browser?: boolean } = {},
  ) {
    const base =
      mode === 'token'
        ? 'Canvas access token rejected (401). Check CANVAS_TOKEN — it may be expired or revoked.'
        : mode === 'session'
          ? opts.browser
            ? 'Canvas rejected the session read from your browser (401). Sign back into Canvas in your browser (the tab the ContextMint Bridge extension reads), then retry.'
            : 'Canvas session login failed (401). Check CANVAS_USERNAME / CANVAS_PASSWORD — they may have changed, or the account may be locked or behind SSO.'
          : 'Canvas OAuth refresh failed. Check CANVAS_CLIENT_ID, CANVAS_CLIENT_SECRET, CANVAS_REFRESH_TOKEN.';
    super(detail ? `${base} (${detail})` : base);
    this.name = 'TokenExpiredError';
  }
}

export class CanvasUnreachableError extends Error {
  constructor(public status: number) {
    super(`Canvas unreachable (status ${status})`);
    this.name = 'CanvasUnreachableError';
  }
}

export class PaginationOriginError extends Error {
  constructor(public origin: string) {
    super(`PaginationOriginRejected: Canvas sent a next-page link off ${origin}; stopped without following it (the request carries your Canvas credential).`);
    this.name = 'PaginationOriginError';
  }
}

export class DownloadUrlRejectedError extends Error {
  constructor(public url: string, reason: string) {
    super(`DownloadUrlRejected: ${reason}; use the \`url\` from canvas_list_course_files. Got: ${url}`);
    this.name = 'DownloadUrlRejectedError';
  }
}
export class DownloadTooLargeError extends Error {
  constructor(public maxBytes: number) {
    super(`DownloadTooLarge: the file is larger than the ${maxBytes} bytes canvas_download_file accepts.`);
    this.name = 'DownloadTooLargeError';
  }
}
export class DownloadDestinationRejectedError extends Error {
  constructor(public path: string, public root: string) {
    super(
      `DownloadDestinationRejected: destinationPath must be inside ${root} ` +
        `(set CANVAS_OUTPUT_DIR to change it). Got: ${path}`,
    );
    this.name = 'DownloadDestinationRejectedError';
  }
}
/**
 * Write a download to its (already confined) destination without ever
 * following a symlink at the final path component (fleet-audit#925). The
 * pre-flight lstat in download() is separated from this write by a network
 * fetch, so a link can be planted in between; O_NOFOLLOW makes the open itself
 * refuse it (ELOOP), and O_EXCL (without overwrite) refuses anything that
 * appeared at all. New files are created owner-only (0600): they are a
 * student's school records.
 *
 * The body is streamed chunk by chunk (fleet-audit#989: a lecture video
 * buffered whole could run to hundreds of MB) and stops at `maxBytes`. On any
 * failure mid-stream — the cap, a timeout, the caller cancelling — the
 * partial file is removed rather than left looking like a finished download.
 * Returns the number of bytes written.
 */
async function writeConfined(
  dest: string, requested: string, body: ReadableStream<Uint8Array> | null,
  overwrite: boolean, maxBytes: number,
): Promise<number> {
  // O_NOFOLLOW is POSIX-only: on Windows it is undefined, which `|` coerces to 0.
  const { O_WRONLY, O_CREAT, O_TRUNC, O_EXCL, O_NOFOLLOW } = fsConstants;
  const flags = O_WRONLY | O_CREAT | O_NOFOLLOW | (overwrite ? O_TRUNC : O_EXCL);
  let handle;
  try {
    handle = await open(dest, flags, 0o600);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') throw new InvalidPathError(requested, 'is a symlink');
    if (code === 'EEXIST') throw new FileExistsError(requested);
    if (code === 'EISDIR') throw new InvalidPathError(requested);
    throw e;
  }
  let bytes = 0;
  try {
    if (body) {
      for await (const chunk of body) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new DownloadTooLargeError(maxBytes);
        await handle.write(chunk);
      }
    }
  } catch (e) {
    await handle.close();
    await rm(dest, { force: true });
    throw e;
  }
  await handle.close();
  return bytes;
}

export class InvalidPathError extends Error {
  constructor(public path: string, reason = 'must be a filename, not a directory') {
    super(`InvalidPath: destinationPath ${reason}: ${path}`);
    this.name = 'InvalidPathError';
  }
}
export class ParentDirectoryMissingError extends Error {
  constructor(public path: string) {
    super(`ParentDirectoryMissing: ${path}`);
    this.name = 'ParentDirectoryMissingError';
  }
}
export class FileExistsError extends Error {
  constructor(public path: string) {
    super(`FileExists at ${path}. Pass overwrite:true to replace.`);
    this.name = 'FileExistsError';
  }
}
