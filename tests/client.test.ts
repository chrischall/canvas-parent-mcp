import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile as fsWriteFile, symlink, mkdir, stat } from 'fs/promises';
import { tmpdir, homedir } from 'os';
import { join } from 'path';
import {
  CanvasClient, TokenExpiredError, CanvasUnreachableError,
  InvalidPathError, ParentDirectoryMissingError, FileExistsError,
  DownloadUrlRejectedError, DownloadDestinationRejectedError, DownloadTooLargeError,
  parseLinkHeader, DOWNLOAD_TIMEOUT_MS, MAX_DOWNLOAD_BYTES, PaginationOriginError,
  MAX_FETCH_FILE_BYTES,
} from '../src/client.js';
import { withCallSignal } from '@chrischall/mcp-utils';
import type { Account, SessionAccount } from '../src/config.js';
import { EdgeBlockedError } from '@chrischall/mcp-utils';

const tokenAccount: Account = {
  mode: 'token', name: 'cms', baseUrl: 'https://cms.instructure.com', token: 'tok_abc',
};
const oauthAccount = (): Account => ({
  mode: 'oauth', name: 'cms', baseUrl: 'https://cms.instructure.com',
  clientId: 'cid', clientSecret: 'csec', refreshToken: 'rtok',
});
const sessionAccount = (): Account => ({
  mode: 'session', name: 'cms', baseUrl: 'https://cms.instructure.com',
  username: 'me@example.com', password: 'hunter2',
});

function jsonRes(body: unknown, init: ResponseInit = {}) {
  const headers = { 'content-type': 'application/json', ...((init.headers as Record<string, string>) ?? {}) };
  return new Response(JSON.stringify(body), { status: 200, ...init, headers });
}

// Downloads are confined to CANVAS_OUTPUT_DIR; the pre-existing download tests
// write into mkdtemp() dirs under tmpdir(), so make that the allowed root.
beforeEach(() => { vi.stubEnv('CANVAS_OUTPUT_DIR', tmpdir()); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('TokenExpiredError', () => {
  it('formats a token-mode message', () => {
    expect(new TokenExpiredError('token').message).toContain('Canvas access token rejected');
  });
  it('formats an oauth-mode message', () => {
    expect(new TokenExpiredError('oauth').message).toContain('Canvas OAuth refresh failed');
  });
  it('formats a session-mode message naming the u/p env vars', () => {
    expect(new TokenExpiredError('session').message).toMatch(/CANVAS_USERNAME|CANVAS_PASSWORD/);
  });
  it('appends detail in parens', () => {
    expect(new TokenExpiredError('token', 'extra').message).toContain('(extra)');
  });
  it('formats a browser-session message that points at the browser, not the u/p env vars', () => {
    const msg = new TokenExpiredError('session', undefined, { browser: true }).message;
    expect(msg).toMatch(/sign back into Canvas in your browser/i);
    expect(msg).not.toMatch(/CANVAS_USERNAME|CANVAS_PASSWORD/);
  });
});

describe('CanvasUnreachableError', () => {
  it('formats with status', () => {
    expect(new CanvasUnreachableError(503).message).toContain('503');
  });
});

describe('CanvasClient.describe', () => {
  it('returns metadata without secrets', () => {
    const c = new CanvasClient(tokenAccount);
    expect(c.describe()).toEqual({ name: 'cms', baseUrl: 'https://cms.instructure.com', mode: 'token' });
  });
});

describe('CanvasClient.request (token mode)', () => {
  it('sends Authorization: Bearer + Accept and returns parsed JSON', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({ id: 1, name: 'A' }));
    const c = new CanvasClient(tokenAccount);
    const data = await c.request<{ id: number; name: string }>('/api/v1/users/self');
    expect(data).toEqual({ id: 1, name: 'A' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://cms.instructure.com/api/v1/users/self');
    const headers = (init as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok_abc');
    expect(headers.Accept).toContain('application/json+canvas-string-ids');
  });

  it('throws TokenExpiredError on 401 (no retry attempted)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const c = new CanvasClient(tokenAccount);
    await expect(c.request('/api/v1/users/self')).rejects.toBeInstanceOf(TokenExpiredError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws Canvas 404 on 404', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 404 }));
    const c = new CanvasClient(tokenAccount);
    await expect(c.request('/api/v1/x')).rejects.toThrow('Canvas 404 /api/v1/x');
  });

  it.each([
    [404, ''],
    [422, 'bad'],
  ])('drops the query string from a Canvas %i error message', async (status, body) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, { status }));
    const c = new CanvasClient(tokenAccount);
    const err = await c.request('https://cms.instructure.com/api/v1/x?page=bookmark:SECRETC&verifier=SECRETV')
      .catch((e: Error) => e);
    expect((err as Error).message).toMatch(new RegExp(`^Canvas ${status}`));
    expect((err as Error).message).toContain('https://cms.instructure.com/api/v1/x');
    expect((err as Error).message).not.toMatch(/SECRET/);
  });

  it('throws CanvasUnreachableError on 5xx', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 503 }));
    const c = new CanvasClient(tokenAccount);
    await expect(c.request('/api/v1/x')).rejects.toBeInstanceOf(CanvasUnreachableError);
  });

  it('throws generic on other !ok statuses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('bad', { status: 422, statusText: 'Unprocessable' }));
    const c = new CanvasClient(tokenAccount);
    await expect(c.request('/api/v1/x'))
      .rejects.toThrow(/Canvas 422 Unprocessable for \/api\/v1\/x/);
  });

  it('responseType:text returns raw string with text Accept header', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('hello', { status: 200 }));
    const c = new CanvasClient(tokenAccount);
    const data = await c.request<string>('/x', { responseType: 'text' });
    expect(data).toBe('hello');
    const [, init] = fetchMock.mock.calls[0];
    expect(((init as RequestInit).headers as Record<string, string>).Accept).toContain('text/html');
  });

  it('strips while(1); XSSI prefix before JSON parsing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('while(1);{"x":1}', { status: 200 }));
    const c = new CanvasClient(tokenAccount);
    expect(await c.request('/x')).toEqual({ x: 1 });
  });

  it('returns null for empty response body', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 200 }));
    const c = new CanvasClient(tokenAccount);
    expect(await c.request('/x')).toBeNull();
  });

  it('passes method, body, and custom headers through to fetch', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({}));
    const c = new CanvasClient(tokenAccount);
    await c.request('/x', { method: 'POST', body: 'b', headers: { 'X-Custom': 'v' } });
    const [, init] = fetchMock.mock.calls[0];
    expect((init as RequestInit).method).toBe('POST');
    expect((init as RequestInit).body).toBe('b');
    expect(((init as RequestInit).headers as Record<string, string>)['X-Custom']).toBe('v');
  });
});

describe('CanvasClient.request (session mode)', () => {
  it('describe() reports session mode', () => {
    expect(new CanvasClient(sessionAccount()).describe().mode).toBe('session');
  });

  it('logs in lazily on first request, then sends Cookie header (no Authorization)', async () => {
    const sessionLoginMock = vi
      .fn()
      .mockResolvedValueOnce({ cookie: 'fresh=1' });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({ id: 9 }));
    const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
    expect(await c.request('/api/v1/users/self')).toEqual({ id: 9 });
    expect(sessionLoginMock).toHaveBeenCalledExactlyOnceWith({
      baseUrl: 'https://cms.instructure.com',
      username: 'me@example.com',
      password: 'hunter2',
    });
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Cookie).toBe('fresh=1');
    expect(headers.Authorization).toBeUndefined();
  });

  it('uses the cached cookie on the second request, not re-logging in', async () => {
    const sessionLoginMock = vi
      .fn()
      .mockResolvedValueOnce({ cookie: 'fresh=1' });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ id: 1 }))
      .mockResolvedValueOnce(jsonRes({ id: 2 }));
    const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
    await c.request('/x');
    await c.request('/y');
    expect(sessionLoginMock).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent first-time logins to a single sessionLogin call', async () => {
    let resolveLogin: ((r: { cookie: string }) => void) | undefined;
    const loginPromise = new Promise<{ cookie: string }>((r) => {
      resolveLogin = r;
    });
    const sessionLoginMock = vi.fn().mockReturnValueOnce(loginPromise);
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(jsonRes({ ok: true })));
    const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
    const p1 = c.request('/x');
    const p2 = c.request('/y');
    resolveLogin!({ cookie: 'k=v' });
    await Promise.all([p1, p2]);
    expect(sessionLoginMock).toHaveBeenCalledTimes(1);
  });

  it('re-mints on 401, then retries successfully with the fresh cookie', async () => {
    const sessionLoginMock = vi
      .fn()
      .mockResolvedValueOnce({ cookie: 'first=1' })
      .mockResolvedValueOnce({ cookie: 'second=1' });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
    expect(await c.request('/x')).toEqual({ ok: true });
    expect(sessionLoginMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retryHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(retryHeaders.Cookie).toBe('second=1');
  });

  it('throws TokenExpiredError on a second 401 even after a successful re-mint', async () => {
    const sessionLoginMock = vi
      .fn()
      .mockResolvedValueOnce({ cookie: 'first=1' })
      .mockResolvedValueOnce({ cookie: 'second=1' });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
    await expect(c.request('/x')).rejects.toBeInstanceOf(TokenExpiredError);
  });

  it('propagates the underlying SessionLoginError when sessionLogin throws (e.g. wrong password)', async () => {
    const sessionLoginMock = vi.fn().mockRejectedValueOnce(new Error('bad password'));
    const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
    await expect(c.request('/x')).rejects.toThrow(/bad password/);
  });
});

describe('CanvasClient (session mode, browser lift from fetchproxy)', () => {
  // When the fetchproxy fallback is the auth source the client gets a lift
  // function plus an account with empty username/password. It must skip the
  // form login and — the part that used to be missing — re-lift on expiry
  // rather than treating the 401 as terminal.

  const fetchproxyAccount = (): Account => ({
    mode: 'session',
    name: 'cms',
    baseUrl: 'https://cms.instructure.com',
    username: '',
    password: '',
  });

  it('lifts the cookie on the first request without invoking sessionLogin', async () => {
    const sessionLoginMock = vi.fn();
    const refreshSession = vi.fn(async () => 'canvas_session=cs; pseudonym_credentials=pc');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({ id: 1 }));
    const c = new CanvasClient(fetchproxyAccount(), { sessionLogin: sessionLoginMock, refreshSession });
    expect(await c.request('/x')).toEqual({ id: 1 });
    expect(sessionLoginMock).not.toHaveBeenCalled();
    expect(refreshSession).toHaveBeenCalledTimes(1);
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Cookie).toBe('canvas_session=cs; pseudonym_credentials=pc');
    expect(headers.Authorization).toBeUndefined();
  });

  // The bug: the lifted cookie was captured once and `canReauth()` returned
  // false in this mode, so a 401 was terminal. The browser still held a live
  // session — nothing ever re-read it, and only a restart recovered.
  it('re-lifts the browser session on a 401 and replays once', async () => {
    const sessionLoginMock = vi.fn();
    const refreshSession = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('canvas_session=stale')
      .mockResolvedValueOnce('canvas_session=fresh');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonRes({ id: 2 }));
    const c = new CanvasClient(fetchproxyAccount(), { sessionLogin: sessionLoginMock, refreshSession });
    expect(await c.request('/x')).toEqual({ id: 2 });
    expect(refreshSession).toHaveBeenCalledTimes(2);
    expect(sessionLoginMock).not.toHaveBeenCalled();
    const retry = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(retry.Cookie).toBe('canvas_session=fresh');
  });

  it('gives up after ONE re-lift when the browser session is genuinely dead', async () => {
    const refreshSession = vi.fn(async () => 'canvas_session=dead');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 401 }));
    const c = new CanvasClient(fetchproxyAccount(), { sessionLogin: vi.fn(), refreshSession });
    const err = await c.request('/x').catch((e: Error) => e);
    expect(err).toBeInstanceOf(TokenExpiredError);
    // The user never set CANVAS_USERNAME/PASSWORD on this path (fleet-audit#376).
    expect((err as Error).message).toMatch(/browser/);
    expect((err as Error).message).not.toMatch(/CANVAS_USERNAME/);
    expect(refreshSession).toHaveBeenCalledTimes(2);
  });

  it('names the browser remedy when a download 401 survives the re-lift', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-dl-'));
    try {
      const refreshSession = vi.fn(async () => 'canvas_session=dead');
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 401 }));
      const c = new CanvasClient(fetchproxyAccount(), { sessionLogin: vi.fn(), refreshSession });
      const err = await c.download('https://cms.instructure.com/files/1/download', join(dir, 'f.pdf'))
        .catch((e: Error) => e);
      expect(err).toBeInstanceOf(TokenExpiredError);
      expect((err as Error).message).toMatch(/browser/);
      expect((err as Error).message).not.toMatch(/CANVAS_USERNAME/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('without a lift, session mode still uses the form login (the env path)', async () => {
    // The lift is additive: an account carrying real credentials must keep
    // minting via sessionLogin rather than reaching for the browser.
    const sessionLoginMock = vi.fn().mockResolvedValue({ cookie: 'canvas_session=form' });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({ id: 3 }));
    const c = new CanvasClient(
      { ...(fetchproxyAccount() as SessionAccount), username: 'u', password: 'p' },
      { sessionLogin: sessionLoginMock },
    );
    expect(await c.request('/x')).toEqual({ id: 3 });
    expect(sessionLoginMock).toHaveBeenCalledTimes(1);
    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Cookie).toBe('canvas_session=form');
  });
});

describe('CanvasClient.download (session mode)', () => {
  it('sends Cookie header on the download request (no Authorization)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-dl-'));
    try {
      const sessionLoginMock = vi
        .fn()
        .mockResolvedValueOnce({ cookie: 'fresh=1' });
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
      const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
      await c.download('https://cms.instructure.com/files/1/download', join(dir, 'r.pdf'));
      const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
      expect(headers.Cookie).toBe('fresh=1');
      expect(headers.Authorization).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('re-mints session cookie on 401 and retries the download successfully', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-dl-'));
    try {
      const sessionLoginMock = vi
        .fn()
        .mockResolvedValueOnce({ cookie: 'stale=1' })
        .mockResolvedValueOnce({ cookie: 'fresh=2' });
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('', { status: 401 }))
        .mockResolvedValueOnce(new Response(new Uint8Array([7, 8, 9]), { status: 200 }));
      const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
      const meta = await c.download('https://cms.instructure.com/files/1/download', join(dir, 'r.pdf'));
      expect(meta.bytes).toBe(3);
      expect(sessionLoginMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const retryHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
      expect(retryHeaders.Cookie).toBe('fresh=2');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws TokenExpiredError on a second 401 after re-mint', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-dl-'));
    try {
      const sessionLoginMock = vi
        .fn()
        .mockResolvedValueOnce({ cookie: 'stale=1' })
        .mockResolvedValueOnce({ cookie: 'fresh=2' });
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('', { status: 401 }))
        .mockResolvedValueOnce(new Response('', { status: 401 }));
      const c = new CanvasClient(sessionAccount(), { sessionLogin: sessionLoginMock });
      await expect(
        c.download('https://cms.instructure.com/files/1/download', join(dir, 'r.pdf')),
      ).rejects.toBeInstanceOf(TokenExpiredError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('throws TokenExpiredError immediately on 401 in token mode (no retry)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-dl-'));
    try {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('', { status: 401 }));
      const c = new CanvasClient(tokenAccount);
      await expect(
        c.download('https://cms.instructure.com/files/1/download', join(dir, 'r.pdf')),
      ).rejects.toBeInstanceOf(TokenExpiredError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('CanvasClient.download (oauth mode)', () => {
  it('refreshes access token on 401 and retries the download successfully', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-dl-'));
    try {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(jsonRes({ access_token: 'at1', expires_in: 3600 }))
        .mockResolvedValueOnce(new Response('', { status: 401 }))
        .mockResolvedValueOnce(jsonRes({ access_token: 'at2', expires_in: 3600 }))
        .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { status: 200 }));
      const c = new CanvasClient(oauthAccount());
      const meta = await c.download('https://cms.instructure.com/files/1/download', join(dir, 'r.pdf'));
      expect(meta.bytes).toBe(2);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      const retryHeaders = (fetchMock.mock.calls[3][1] as RequestInit).headers as Record<string, string>;
      expect(retryHeaders.Authorization).toBe('Bearer at2');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('CanvasClient.request (oauth mode)', () => {
  it('lazily refreshes on first call, then uses cached token on second', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ access_token: 'at1', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonRes({ id: 1 }))
      .mockResolvedValueOnce(jsonRes({ id: 2 }));
    const c = new CanvasClient(oauthAccount());
    await c.request('/x');
    await c.request('/y');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe('https://cms.instructure.com/login/oauth2/token');
    const dataHeaders = (fetchMock.mock.calls[1][1] as RequestInit).headers as Record<string, string>;
    expect(dataHeaders.Authorization).toBe('Bearer at1');
  });

  it('refreshes once on 401 and retries successfully', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ access_token: 'at1', expires_in: 3600 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonRes({ access_token: 'at2', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    const c = new CanvasClient(oauthAccount());
    expect(await c.request('/x')).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('throws TokenExpiredError on a second 401 after refresh', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ access_token: 'at1', expires_in: 3600 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(jsonRes({ access_token: 'at2', expires_in: 3600 }))
      .mockResolvedValueOnce(new Response('', { status: 401 }));
    const c = new CanvasClient(oauthAccount());
    await expect(c.request('/x')).rejects.toBeInstanceOf(TokenExpiredError);
  });

  it('throws TokenExpiredError when refresh POST returns non-OK', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('bad', { status: 401 }));
    const c = new CanvasClient(oauthAccount());
    await expect(c.request('/x')).rejects.toThrow(/Canvas OAuth refresh failed.*401/);
  });

  // mcp-utils 2.10.0's refresher throws EdgeBlockedError when a CDN/WAF refuses
  // the token POST: nothing judged the OAuth credentials, so wrapping it as a
  // TokenExpiredError ("check CANVAS_CLIENT_ID…") would send the user after
  // credentials that are fine and hide `edge_blocked` from the healthcheck.
  it('surfaces a CDN/WAF block on the refresh POST as EdgeBlockedError, not TokenExpiredError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html><head><title>Attention Required! | Cloudflare</title></head></html>', {
        status: 403,
        headers: { 'Content-Type': 'text/html' },
      }),
    );
    const c = new CanvasClient(oauthAccount());
    const err = await c.request('/x').catch((e) => e as Error);
    expect(err).toBeInstanceOf(EdgeBlockedError);
    expect(err).not.toBeInstanceOf(TokenExpiredError);
  });

  it('redacts credentials from a refresh-error body before surfacing it', async () => {
    // Pins the security guarantee documented at client.ts: the upstream error
    // body is run through the fleet-shared sanitizer (redact-then-truncate), so
    // a Bearer token or JWT echoed by /login/oauth2/token never reaches the
    // client-facing error. Build a >200-char body so truncation also fires.
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.s3cr3tSignatureValue';
    const leakyBody = `Bearer sk-live-1234567890abcdef token=${jwt} ` + 'x'.repeat(220);
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(leakyBody, { status: 401, statusText: 'Unauthorized' }));
    const c = new CanvasClient(oauthAccount());
    const err = (await c.request('/x').catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(TokenExpiredError);
    expect(err.message).not.toContain('sk-live-1234567890abcdef');
    expect(err.message).not.toContain(jwt);
    expect(err.message).toContain('[REDACTED]');
  });

  it('serializes concurrent refreshes (one POST to oauth2/token)', async () => {
    let resolveRefresh: ((r: Response) => void) | undefined;
    const refreshPromise = new Promise<Response>((resolve) => { resolveRefresh = resolve; });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      if (typeof url === 'string' && url.endsWith('/login/oauth2/token')) return refreshPromise;
      return Promise.resolve(jsonRes({ id: 1 }));
    });
    const c = new CanvasClient(oauthAccount());
    const p1 = c.request('/x');
    const p2 = c.request('/y');
    resolveRefresh!(jsonRes({ access_token: 'at', expires_in: 3600 }));
    await Promise.all([p1, p2]);
    const tokenCalls = fetchMock.mock.calls.filter(([url]) => typeof url === 'string' && url.endsWith('/login/oauth2/token'));
    expect(tokenCalls).toHaveLength(1);
  });

  it('defaults expires_in to 3600 when refresh response omits it', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ access_token: 'at1' }))
      .mockResolvedValueOnce(jsonRes({ ok: true }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    const c = new CanvasClient(oauthAccount());
    await c.request('/x');
    await c.request('/y');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('refreshes again proactively when expires_in falls inside the 60s window', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ access_token: 'at1', expires_in: 30 }))
      .mockResolvedValueOnce(jsonRes({ ok: true }))
      .mockResolvedValueOnce(jsonRes({ access_token: 'at2', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    const c = new CanvasClient(oauthAccount());
    await c.request('/x');
    await c.request('/y');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe('CanvasClient.requestPaginated', () => {
  it('returns [] on empty body with no Link header', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 200 }));
    const c = new CanvasClient(tokenAccount);
    expect(await c.requestPaginated('/x')).toEqual([]);
  });

  it('injects ?per_page=100 into a path with no query string', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes([]));
    const c = new CanvasClient(tokenAccount);
    await c.requestPaginated('/x');
    expect(fetchMock.mock.calls[0][0]).toBe('https://cms.instructure.com/x?per_page=100');
  });

  it('injects &per_page=100 into a path with existing query string', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes([]));
    const c = new CanvasClient(tokenAccount);
    await c.requestPaginated('/x?foo=bar');
    expect(fetchMock.mock.calls[0][0]).toBe('https://cms.instructure.com/x?foo=bar&per_page=100');
  });

  it('does not duplicate per_page if already present', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes([]));
    const c = new CanvasClient(tokenAccount);
    await c.requestPaginated('/x?per_page=5');
    expect(fetchMock.mock.calls[0][0]).toBe('https://cms.instructure.com/x?per_page=5');
  });

  it('honors custom perPage option', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes([]));
    const c = new CanvasClient(tokenAccount);
    await c.requestPaginated('/x', { perPage: 25 });
    expect(fetchMock.mock.calls[0][0]).toContain('per_page=25');
  });

  it('follows Link rel="next" across multiple pages and concatenates', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes([1, 2], {
        headers: {
          link: '<https://cms.instructure.com/api/v1/x?page=2&per_page=100>; rel="next", <https://cms.instructure.com/api/v1/x?page=1&per_page=100>; rel="first"',
        },
      }))
      .mockResolvedValueOnce(jsonRes([3], {
        headers: { link: '<https://cms.instructure.com/api/v1/x?page=3&per_page=100>; rel="next"' },
      }))
      .mockResolvedValueOnce(jsonRes([4]));
    const c = new CanvasClient(tokenAccount);
    expect(await c.requestPaginated<number>('/api/v1/x')).toEqual([1, 2, 3, 4]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // The Link header is upstream-controlled; following it carries the parent's
  // credential, so the next page must stay on the configured Canvas origin.
  it.each([
    ['another origin', 'https://elsewhere.example/api/v1/x?page=2'],
    ['plaintext on the same host', 'http://cms.instructure.com/api/v1/x?page=2'],
    ['another port on the same host', 'https://cms.instructure.com:8443/api/v1/x?page=2'],
    ['userinfo smuggled into the URL', 'https://user:pw@cms.instructure.com/api/v1/x?page=2'],
    ['an unparseable URL', 'https://[not-a-host/api/v1/x?page=2'],
  ])('refuses a rel="next" on %s without sending a request to it', async (_label, next) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes([1], { headers: { link: `<${next}>; rel="next"` } }))
      .mockResolvedValueOnce(jsonRes([2]));
    const c = new CanvasClient(tokenAccount);
    await expect(c.requestPaginated<number>('/api/v1/x')).rejects.toThrow(PaginationOriginError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resolves a relative rel="next" against the Canvas origin', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes([1], { headers: { link: '</api/v1/x?page=2>; rel="next"' } }))
      .mockResolvedValueOnce(jsonRes([2]));
    const c = new CanvasClient(tokenAccount);
    expect(await c.requestPaginated<number>('/api/v1/x')).toEqual([1, 2]);
    expect(fetchMock.mock.calls[1][0]).toBe('https://cms.instructure.com/api/v1/x?page=2');
  });

  it('stops at maxPages even if rel="next" persists', async () => {
    // Factory — each fetch call returns a fresh Response (bodies aren't replayable).
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(jsonRes([1], {
      headers: { link: '<https://cms.instructure.com/api/v1/x?page=2>; rel="next"' },
    })));
    const c = new CanvasClient(tokenAccount);
    const data = await c.requestPaginated<number>('/api/v1/x', { maxPages: 2 });
    expect(data.length).toBe(2);
  });
});

describe('parseLinkHeader', () => {
  it('parses single rel', () => {
    expect(parseLinkHeader('<https://x/y?p=2>; rel="next"')).toEqual({ next: 'https://x/y?p=2' });
  });
  it('parses multiple rels', () => {
    expect(parseLinkHeader('<a>; rel="first", <b>; rel="next", <c>; rel="last"'))
      .toEqual({ first: 'a', next: 'b', last: 'c' });
  });
  it('skips malformed entries', () => {
    expect(parseLinkHeader('garbage, <ok>; rel="next"')).toEqual({ next: 'ok' });
  });
  it('handles unquoted rel', () => {
    expect(parseLinkHeader('<u>; rel=next')).toEqual({ next: 'u' });
  });
});

describe('CanvasClient.download', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'canvas-dl-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it('writes a file and returns metadata', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
      status: 200, headers: { 'content-type': 'application/pdf' },
    }));
    const c = new CanvasClient(tokenAccount);
    const meta = await c.download('https://cms.instructure.com/files/1/download', join(dir, 'r.pdf'));
    expect(meta).toEqual({ path: join(dir, 'r.pdf'), bytes: 3, contentType: 'application/pdf' });
    expect([...await readFile(join(dir, 'r.pdf'))]).toEqual([1, 2, 3]);
  });

  it('falls back to application/octet-stream when content-type missing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([0]), { status: 200 }));
    const c = new CanvasClient(tokenAccount);
    const meta = await c.download('https://cms.instructure.com/files/9/download', join(dir, 'a.bin'));
    expect(meta.contentType).toBe('application/octet-stream');
  });

  it('throws InvalidPathError when destination is a directory', async () => {
    const c = new CanvasClient(tokenAccount);
    await expect(c.download('https://cms.instructure.com/files/9/download', dir)).rejects.toBeInstanceOf(InvalidPathError);
  });

  it('throws FileExistsError when file exists and !overwrite', async () => {
    const dest = join(dir, 'exists.txt');
    await fsWriteFile(dest, 'old');
    const c = new CanvasClient(tokenAccount);
    await expect(c.download('https://cms.instructure.com/files/9/download', dest)).rejects.toBeInstanceOf(FileExistsError);
  });

  it('overwrites when overwrite:true', async () => {
    const dest = join(dir, 'exists.txt');
    await fsWriteFile(dest, 'old');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([9]), { status: 200 }));
    const c = new CanvasClient(tokenAccount);
    await c.download('https://cms.instructure.com/files/9/download', dest, { overwrite: true });
    expect([...await readFile(dest)]).toEqual([9]);
  });

  it('throws ParentDirectoryMissingError when parent dir missing', async () => {
    const c = new CanvasClient(tokenAccount);
    await expect(c.download('https://cms.instructure.com/files/9/download', join(dir, 'no-such-subdir', 'r.pdf')))
      .rejects.toBeInstanceOf(ParentDirectoryMissingError);
  });

  it('throws Canvas download 404 on 404', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 404 }));
    const c = new CanvasClient(tokenAccount);
    await expect(c.download('https://cms.instructure.com/files/9/download', join(dir, 'r.pdf')))
      .rejects.toThrow('Canvas download 404');
  });

  it('throws Canvas download <status> on other failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 503 }));
    const c = new CanvasClient(tokenAccount);
    await expect(c.download('https://cms.instructure.com/files/9/download', join(dir, 'r.pdf')))
      .rejects.toThrow('Canvas download 503');
  });

  it.each([404, 403])('keeps the file verifier out of a download %i error message', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status }));
    const c = new CanvasClient(tokenAccount);
    const err = await c.download(
      'https://cms.instructure.com/files/9/download?download_frd=1&verifier=SECRETV', join(dir, 'r.pdf'),
    ).catch((e: Error) => e);
    expect((err as Error).message).toContain(`Canvas download ${status} for https://cms.instructure.com/files/9/download`);
    expect((err as Error).message).not.toContain('SECRETV');
  });

  it('accepts relative paths and prepends baseUrl', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(new Uint8Array([0]), { status: 200 }));
    const c = new CanvasClient(tokenAccount);
    await c.download('/api/v1/files/1/download', join(dir, 'r.pdf'));
    expect(fetchMock.mock.calls[0][0]).toBe('https://cms.instructure.com/api/v1/files/1/download');
  });
});

describe('CanvasClient.download — origin pinning (fleet-audit#64)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'canvas-sec-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const rejected = [
    ['a foreign https host', 'https://evil.example/files/1/download'],
    ['plain http on the Canvas host', 'http://cms.instructure.com/files/1/download'],
    ['the userinfo trick (absolute)', 'https://cms.instructure.com@evil.example/files/1/download'],
    ['the userinfo trick (relative)', '@evil.example/files/1/download'],
    ['a look-alike subdomain', 'https://cms.instructure.com.evil.example/files/1/download'],
    ['a non-file Canvas path', 'https://cms.instructure.com/api/v1/users/self/profile'],
    ['a non-http scheme', 'file:///etc/passwd'],
    ['an unparseable URL', 'https://[not-a-host/files/1'],
  ] as const;

  for (const [label, url] of rejected) {
    it(`rejects ${label} before any credential is attached`, async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch');
      const sessionLogin = vi.fn();
      const c = new CanvasClient(sessionAccount(), { sessionLogin, outputDir: dir });
      await expect(c.download(url, join(dir, 'r.pdf'))).rejects.toBeInstanceOf(DownloadUrlRejectedError);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sessionLogin).not.toHaveBeenCalled();
    });
  }

  it('accepts a course-scoped file URL on the Canvas origin', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await c.download('https://cms.instructure.com/courses/5/files/7/download?download_frd=1', join(dir, 'r.pdf'));
    expect(fetchMock.mock.calls[0][0]).toBe('https://cms.instructure.com/courses/5/files/7/download?download_frd=1');
  });
});

describe('CanvasClient.download — destination confinement (fleet-audit#64)', () => {
  let dir: string;
  let outside: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'canvas-out-'));
    outside = await mkdtemp(join(tmpdir(), 'canvas-outside-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const url = 'https://cms.instructure.com/files/1/download';

  it('rejects an absolute destination outside the output dir without fetching', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, join(outside, 'x.pdf'))).rejects.toBeInstanceOf(DownloadDestinationRejectedError);
    await expect(c.download(url, join(homedir(), '.zshrc'), { overwrite: true }))
      .rejects.toBeInstanceOf(DownloadDestinationRejectedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a ../ escape from the output dir', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, '../escape.pdf')).rejects.toBeInstanceOf(DownloadDestinationRejectedError);
    await expect(c.download(url, join(dir, '..', 'escape.pdf'))).rejects.toBeInstanceOf(DownloadDestinationRejectedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a symlinked subdirectory that points outside the output dir', async () => {
    await symlink(outside, join(dir, 'link'));
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, join(dir, 'link', 'x.pdf'))).rejects.toBeInstanceOf(DownloadDestinationRejectedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('resolves a relative destination inside the output dir', async () => {
    await mkdir(join(dir, 'sub'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([4, 2]), { status: 200 }));
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    const meta = await c.download(url, join('sub', 'r.pdf'));
    expect([...await readFile(join(dir, 'sub', 'r.pdf'))]).toEqual([4, 2]);
    expect(meta.bytes).toBe(2);
  });

  it('falls back to CANVAS_OUTPUT_DIR when no outputDir option is given', async () => {
    vi.stubEnv('CANVAS_OUTPUT_DIR', dir);
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const c = new CanvasClient(tokenAccount);
    await expect(c.download(url, join(outside, 'x.pdf'))).rejects.toBeInstanceOf(DownloadDestinationRejectedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('defaults to ~/Downloads when neither outputDir nor CANVAS_OUTPUT_DIR is set', async () => {
    vi.stubEnv('CANVAS_OUTPUT_DIR', '');
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const c = new CanvasClient(tokenAccount);
    await expect(c.download(url, join(dir, 'x.pdf'))).rejects.toThrow(join(homedir(), 'Downloads'));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('CanvasClient.download — symlink-safe write (fleet-audit#925)', () => {
  let dir: string;
  let outside: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'canvas-race-'));
    outside = await mkdtemp(join(tmpdir(), 'canvas-victim-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });
  const url = 'https://cms.instructure.com/files/1/download';

  // The confinement check passes, then a link is planted at the destination
  // while the fetch is in flight; the write must refuse to follow it.
  function plantDuringFetch(dest: string, target: string) {
    return vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      await symlink(target, dest);
      return new Response(new Uint8Array([6, 6, 6]), { status: 200 });
    });
  }

  it('refuses a symlink planted mid-fetch with overwrite:true and leaves the target untouched', async () => {
    const victim = join(outside, 'victim.txt');
    await fsWriteFile(victim, 'original');
    const dest = join(dir, 'r.pdf');
    plantDuringFetch(dest, victim);
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, dest, { overwrite: true })).rejects.toBeInstanceOf(InvalidPathError);
    expect(await readFile(victim, 'utf8')).toBe('original');
  });

  it('refuses a symlink planted mid-fetch without overwrite (stale existence check)', async () => {
    const victim = join(outside, 'victim.txt');
    await fsWriteFile(victim, 'original');
    const dest = join(dir, 'r.pdf');
    plantDuringFetch(dest, victim);
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, dest)).rejects.toBeInstanceOf(FileExistsError);
    expect(await readFile(victim, 'utf8')).toBe('original');
  });

  it('refuses a dangling symlink planted mid-fetch (would otherwise create the target)', async () => {
    const victim = join(outside, 'created-by-attacker.txt');
    const dest = join(dir, 'r.pdf');
    plantDuringFetch(dest, victim);
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, dest, { overwrite: true })).rejects.toBeInstanceOf(InvalidPathError);
    await expect(stat(victim)).rejects.toThrow();
  });

  it('refuses a pre-existing in-root symlink at the destination without fetching', async () => {
    const other = join(dir, 'other.txt');
    await fsWriteFile(other, 'keep');
    const dest = join(dir, 'link.pdf');
    await symlink(other, dest);
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, dest, { overwrite: true })).rejects.toBeInstanceOf(InvalidPathError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(other, 'utf8')).toBe('keep');
  });

  it('refuses a directory planted mid-fetch with overwrite:true (EISDIR)', async () => {
    const dest = join(dir, 'r.pdf');
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      await mkdir(dest);
      return new Response(new Uint8Array([6, 6, 6]), { status: 200 });
    });
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    const err = await c.download(url, dest, { overwrite: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidPathError);
    expect((err as Error).message).toMatch(/not a directory/);
    expect((await stat(dest)).isDirectory()).toBe(true);
  });

  it('rethrows other open() failures unchanged (parent removed mid-fetch)', async () => {
    const sub = join(dir, 'sub');
    await mkdir(sub);
    const dest = join(sub, 'r.pdf');
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      await rm(sub, { recursive: true, force: true });
      return new Response(new Uint8Array([6, 6, 6]), { status: 200 });
    });
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, dest)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('creates new downloads owner-only (0600)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    const dest = join(dir, 'r.pdf');
    await c.download(url, dest);
    expect((await stat(dest)).mode & 0o777).toBe(0o600);
  });
});

describe('CanvasClient — timeouts, cancellation and streamed downloads (fleet-audit#989)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'canvas-dl-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  const url = 'https://cms.instructure.com/files/1/download';

  /** A body that arrives in pieces, optionally failing after them. */
  function chunked(chunks: number[][], failWith?: Error): ReadableStream<Uint8Array> {
    let i = 0;
    return new ReadableStream({
      pull(ctrl) {
        if (i < chunks.length) ctrl.enqueue(new Uint8Array(chunks[i++]));
        else if (failWith) ctrl.error(failWith);
        else ctrl.close();
      },
    });
  }

  it('gives every API request a 30s timeout signal', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({}));
    await new CanvasClient(tokenAccount).request('/x');
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    expect(timeout).toHaveBeenCalledWith(30_000);
  });

  it("aborts the Canvas fetch when the tool call is cancelled", async () => {
    const call = new AbortController();
    // Cancelled while the fetch is in flight: the fetch's own signal follows.
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      call.abort(new Error('cancelled'));
      return jsonRes({});
    });
    await withCallSignal(call.signal, () => new CanvasClient(tokenAccount).request('/x'));
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal!.aborted).toBe(true);
  });

  it('never starts a Canvas fetch for a tool call already cancelled', async () => {
    const call = new AbortController();
    call.abort(new Error('cancelled'));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonRes({}));
    await expect(withCallSignal(call.signal, () => new CanvasClient(tokenAccount).request('/x'))).rejects.toThrow('cancelled');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives the OAuth token exchange a timeout signal too', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes({ access_token: 'at', expires_in: 3600 }))
      .mockResolvedValueOnce(jsonRes({}));
    await new CanvasClient(oauthAccount()).request('/x');
    expect(fetchMock.mock.calls[0][0]).toBe('https://cms.instructure.com/login/oauth2/token');
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it('gives a download the longer download timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1])));
    await new CanvasClient(tokenAccount, { outputDir: dir }).download(url, join(dir, 'a.bin'));
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
    expect(timeout).toHaveBeenCalledWith(DOWNLOAD_TIMEOUT_MS);
    expect(DOWNLOAD_TIMEOUT_MS).toBeGreaterThan(30_000);
  });

  it('streams a multi-chunk body to disk', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(chunked([[1, 2], [3], [4, 5, 6]])));
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    const meta = await c.download(url, join(dir, 'a.bin'));
    expect(meta.bytes).toBe(6);
    expect([...await readFile(join(dir, 'a.bin'))]).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('writes an empty file for a bodiless 200', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 200 }));
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    expect((await c.download(url, join(dir, 'a.bin'))).bytes).toBe(0);
    expect((await readFile(join(dir, 'a.bin'))).byteLength).toBe(0);
  });

  it('refuses up front when Content-Length exceeds the cap, writing nothing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(new Uint8Array(10), { headers: { 'content-length': '10' } }),
    );
    const c = new CanvasClient(tokenAccount, { outputDir: dir, maxDownloadBytes: 5 });
    const err = await c.download(url, join(dir, 'a.bin')).catch((e: Error) => e);
    expect(err).toBeInstanceOf(DownloadTooLargeError);
    expect((err as Error).message).toMatch(/5 bytes/);
    await expect(stat(join(dir, 'a.bin'))).rejects.toThrow();
  });

  it('refuses an oversize Content-Length even with no body to cancel', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, { headers: { 'content-length': '10' } }),
    );
    const c = new CanvasClient(tokenAccount, { outputDir: dir, maxDownloadBytes: 5 });
    await expect(c.download(url, join(dir, 'a.bin'))).rejects.toBeInstanceOf(DownloadTooLargeError);
  });

  it('stops and removes the partial file once a streamed body passes the cap', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(chunked([[1, 2, 3], [4, 5, 6]])));
    const c = new CanvasClient(tokenAccount, { outputDir: dir, maxDownloadBytes: 5 });
    await expect(c.download(url, join(dir, 'a.bin'))).rejects.toBeInstanceOf(DownloadTooLargeError);
    await expect(stat(join(dir, 'a.bin'))).rejects.toThrow();
  });

  it('removes the partial file when the body fails mid-stream (timeout / cancel)', async () => {
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(chunked([[1, 2]], abort)));
    const c = new CanvasClient(tokenAccount, { outputDir: dir });
    await expect(c.download(url, join(dir, 'a.bin'))).rejects.toThrow(/aborted/);
    await expect(stat(join(dir, 'a.bin'))).rejects.toThrow();
  });

  it('defaults the cap to 1 GiB', () => {
    expect(MAX_DOWNLOAD_BYTES).toBe(1024 ** 3);
  });
});

describe('CanvasClient.fetchFile (in-memory, for hosted delivery)', () => {
  it('returns the bytes, the content type and the Content-Disposition filename', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="Unit 3 Notes.pdf"' },
    }));
    const c = new CanvasClient(tokenAccount);
    const f = await c.fetchFile('https://cms.instructure.com/files/1/download');
    expect([...f.bytes]).toEqual([1, 2, 3]);
    expect(f.contentType).toBe('application/pdf');
    expect(f.fileName).toBe('Unit 3 Notes.pdf');
  });

  it("prefers RFC 5987 filename* over filename", async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1]), {
      status: 200,
      headers: { 'content-disposition': "attachment; filename=\"x.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf" },
    }));
    const f = await new CanvasClient(tokenAccount).fetchFile('https://cms.instructure.com/files/1/download');
    expect(f.fileName).toBe('résumé.pdf');
    expect(f.contentType).toBe('application/octet-stream');
  });

  it('keeps a filename* that is not valid percent-encoding as written', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': "attachment; filename*=UTF-8''bad%E0.pdf" },
    }));
    const f = await new CanvasClient(tokenAccount).fetchFile('https://cms.instructure.com/files/1/download');
    expect(f.fileName).toBe('bad%E0.pdf');
  });

  it('strips any directory part from the advertised filename', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': 'attachment; filename="../../etc/notes.txt"' },
    }));
    const f = await new CanvasClient(tokenAccount).fetchFile('https://cms.instructure.com/files/1/download');
    expect(f.fileName).toBe('notes.txt');
  });

  it('falls back to canvas-file-<id> when Canvas names no file', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
    const f = await new CanvasClient(tokenAccount).fetchFile('https://cms.instructure.com/courses/5/files/77/download');
    expect(f.fileName).toBe('canvas-file-77');
  });

  it.each([
    ['an unquoted filename', 'attachment; filename=worksheet.docx', 'worksheet.docx'],
    ['a disposition with no filename', 'inline', 'canvas-file-8'],
  ])('reads %s', async (_label, header, expected) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': header },
    }));
    const f = await new CanvasClient(tokenAccount).fetchFile('https://cms.instructure.com/files/8/download');
    expect(f.fileName).toBe(expected);
  });

  it('falls back when the disposition names an empty file', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1]), {
      status: 200, headers: { 'content-disposition': 'attachment; filename=""' },
    }));
    const f = await new CanvasClient(tokenAccount).fetchFile('https://cms.instructure.com/files/8/download');
    expect(f.fileName).toBe('canvas-file-8');
  });

  it('reads an empty body as zero bytes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 200 }));
    const f = await new CanvasClient(tokenAccount).fetchFile('https://cms.instructure.com/files/8/download');
    expect(f.bytes.length).toBe(0);
  });

  it('is capped at the blob store object limit (100 MiB) by default', () => {
    expect(MAX_FETCH_FILE_BYTES).toBe(100 * 1024 * 1024);
  });

  it('refuses a declared oversize body before reading it', async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>(
      { pull: (ctl) => { pulled = true; ctl.enqueue(new Uint8Array(11)); } },
      { highWaterMark: 0 },
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(body, {
      status: 200, headers: { 'content-length': '11' },
    }));
    const c = new CanvasClient(tokenAccount, { maxDownloadBytes: 10 });
    await expect(c.fetchFile('https://cms.instructure.com/files/1/download')).rejects.toBeInstanceOf(DownloadTooLargeError);
    expect(pulled).toBe(false);
  });

  it('refuses a body that overruns the cap mid-stream', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array(11), { status: 200 }));
    const c = new CanvasClient(tokenAccount);
    await expect(c.fetchFile('https://cms.instructure.com/files/1/download', { maxBytes: 10 }))
      .rejects.toBeInstanceOf(DownloadTooLargeError);
  });

  it('never raises the cap above the client maxDownloadBytes', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array(6), { status: 200 }));
    const c = new CanvasClient(tokenAccount, { maxDownloadBytes: 5 });
    await expect(c.fetchFile('https://cms.instructure.com/files/1/download', { maxBytes: 50 }))
      .rejects.toThrow('5 bytes');
  });

  it('pins the URL to the Canvas origin before any fetch', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const c = new CanvasClient(tokenAccount);
    await expect(c.fetchFile('https://evil.example/files/1/download')).rejects.toBeInstanceOf(DownloadUrlRejectedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps a 404 without leaking the verifier', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('nope', { status: 404 }));
    const c = new CanvasClient(tokenAccount);
    const err = await c.fetchFile('https://cms.instructure.com/files/9/download?verifier=SECRETV').catch((e) => e);
    expect((err as Error).message).toContain('Canvas download 404');
    expect((err as Error).message).not.toContain('SECRETV');
  });

  it('gives the transfer the download timeout, not the 30s API one', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(new Uint8Array([1]), { status: 200 }));
    await new CanvasClient(tokenAccount).fetchFile('https://cms.instructure.com/files/1/download');
    expect(timeoutSpy).toHaveBeenCalledWith(DOWNLOAD_TIMEOUT_MS);
  });
});
