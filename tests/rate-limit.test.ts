import { describe, it, expect, vi, afterEach } from 'vitest';
import { RateLimitedError, withCallSignal } from '@chrischall/mcp-utils';
import {
  CanvasClient, TokenExpiredError, MAX_RATE_LIMIT_RETRIES, MAX_RATE_LIMIT_WAIT_MS, DEFAULT_MIN_INTERVAL_MS,
} from '../src/client.js';
import type { Account } from '../src/config.js';

const tokenAccount: Account = {
  mode: 'token', name: 'cms', baseUrl: 'https://cms.instructure.com', token: 'tok_abc',
};

function jsonRes(body: unknown, init: ResponseInit = {}) {
  const headers = { 'content-type': 'application/json', ...((init.headers as Record<string, string>) ?? {}) };
  return new Response(JSON.stringify(body), { status: 200, ...init, headers });
}

/** Canvas's throttle answer: a 403 whose body says so, with the bucket at zero. */
function canvasThrottled(headers: Record<string, string> = {}) {
  return new Response('403 Forbidden (Rate Limit Exceeded)', {
    status: 403, statusText: 'Forbidden', headers: { 'x-rate-limit-remaining': '0', ...headers },
  });
}

function client() {
  const sleeps: number[] = [];
  const c = new CanvasClient(tokenAccount, {
    minIntervalMs: 0,
    sleep: async (ms: number) => { sleeps.push(ms); },
  });
  return { c, sleeps };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('CanvasClient — rate limits', () => {
  it('backs off and retries a 403 "Rate Limit Exceeded"', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(canvasThrottled())
      .mockResolvedValueOnce(jsonRes({ id: 1 }));
    const { c, sleeps } = client();
    await expect(c.request('/api/v1/users/self')).resolves.toEqual({ id: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toHaveLength(1);
    expect(sleeps[0]).toBeGreaterThan(0);
  });

  it('treats a 403 with X-Rate-Limit-Remaining at zero as the rate limit even without the body text', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 403, headers: { 'x-rate-limit-remaining': '0.0' } }))
      .mockResolvedValueOnce(jsonRes({ id: 2 }));
    const { c } = client();
    await expect(c.request('/api/v1/users/self')).resolves.toEqual({ id: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('honours Retry-After on a 429', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '2' } }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    const { c, sleeps } = client();
    await expect(c.request('/api/v1/x')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([2000]);
  });

  it('caps a long Retry-After so the call still finishes promptly', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '600' } }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    const { c, sleeps } = client();
    await c.request('/api/v1/x');
    expect(sleeps[0]).toBeLessThanOrEqual(MAX_RATE_LIMIT_WAIT_MS);
  });

  it('gives up after a bounded number of retries with a rate-limit error', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => canvasThrottled({ 'retry-after': '1' }));
    const { c, sleeps } = client();
    const err = await c.request('/api/v1/x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(MAX_RATE_LIMIT_RETRIES).toBeLessThanOrEqual(2);
    expect(fetchMock).toHaveBeenCalledTimes(MAX_RATE_LIMIT_RETRIES + 1);
    expect(sleeps).toHaveLength(MAX_RATE_LIMIT_RETRIES);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(MAX_RATE_LIMIT_RETRIES * MAX_RATE_LIMIT_WAIT_MS);
  });

  it('retries a rate-limited page of a paginated read', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonRes([{ id: 1 }], {
        headers: { link: '<https://cms.instructure.com/api/v1/courses?page=2&per_page=100>; rel="next"' },
      }))
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(jsonRes([{ id: 2 }]));
    const { c } = client();
    await expect(c.requestPaginated('/api/v1/courses')).resolves.toEqual([{ id: 1 }, { id: 2 }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('never retries an ordinary 403', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('{"status":"unauthorized","errors":[{"message":"user not authorized to perform that action"}]}', {
        status: 403, statusText: 'Forbidden',
        headers: { 'content-type': 'application/json', 'x-rate-limit-remaining': '642.5' },
      }),
    );
    const { c, sleeps } = client();
    await expect(c.request('/api/v1/x')).rejects.toThrow(/Canvas 403/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('never retries a 401', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 401 }));
    const { c, sleeps } = client();
    await expect(c.request('/api/v1/x')).rejects.toBeInstanceOf(TokenExpiredError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});

describe('CanvasClient — request pacing', () => {
  it('spaces consecutive requests by a light default interval', () => {
    expect(DEFAULT_MIN_INTERVAL_MS).toBeGreaterThanOrEqual(200);
    expect(DEFAULT_MIN_INTERVAL_MS).toBeLessThanOrEqual(300);
  });

  it('starts concurrent requests no closer together than the interval', async () => {
    const starts: number[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      starts.push(Date.now());
      return jsonRes({ ok: true });
    });
    const c = new CanvasClient(tokenAccount, { minIntervalMs: 40 });
    await Promise.all([c.request('/api/v1/a'), c.request('/api/v1/b'), c.request('/api/v1/c')]);
    expect(starts).toHaveLength(3);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(35);
  });
});

describe('CanvasClient — rate-limit wait', () => {
  it('waits for real when no sleep is injected (Retry-After: 0)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '0' } }))
      .mockResolvedValueOnce(jsonRes({ ok: true }));
    const c = new CanvasClient(tokenAccount, { minIntervalMs: 0 });
    await expect(c.request('/api/v1/x')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops waiting and sends nothing more when the tool call is cancelled mid-wait', async () => {
    const call = new AbortController();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      setTimeout(() => call.abort(new Error('cancelled')), 10);
      return new Response('', { status: 429, headers: { 'retry-after': '5' } });
    });
    const c = new CanvasClient(tokenAccount, { minIntervalMs: 0 });
    await expect(withCallSignal(call.signal, () => c.request('/api/v1/x'))).rejects.toThrow('cancelled');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not wait at all when the tool call was cancelled before the wait', async () => {
    const call = new AbortController();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      call.abort(new Error('cancelled'));
      return new Response('', { status: 429 });
    });
    const c = new CanvasClient(tokenAccount, { minIntervalMs: 0 });
    await expect(withCallSignal(call.signal, () => c.request('/api/v1/x'))).rejects.toThrow('cancelled');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports the rate limit without a wait when Canvas names none', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 429 }));
    const { c } = client();
    const err = (await c.request('/api/v1/x').catch((e: unknown) => e)) as RateLimitedError;
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.retryAfterMs).toBeUndefined();
  });
});
