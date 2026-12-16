import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { restoreEnvAfterEach } from '@chrischall/mcp-utils/test';
import { CanvasClient } from '../../src/client.js';
import { registerAnnouncementTools } from '../../src/tools/announcements.js';

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
const account = { mode: 'token' as const, name: 'cms', baseUrl: 'https://cms.instructure.com', token: 't' };

function setup(announcements: unknown[] = [], courses: unknown[] = []) {
  const client = new CanvasClient(account);
  const pagSpy = vi.spyOn(client, 'requestPaginated').mockImplementation(
    (async (path: string) => (path.startsWith('/api/v1/announcements') ? announcements : courses)) as never,
  );
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  const handlers = new Map<string, Handler>();
  vi.spyOn(server, 'registerTool').mockImplementation((name: string, _c: unknown, cb: unknown) => {
    handlers.set(name, cb as Handler);
    return undefined as never;
  });
  registerAnnouncementTools(server, client);
  return { handlers, pagSpy };
}

afterEach(() => vi.restoreAllMocks());

describe('canvas_list_announcements', () => {
  it.each([{}, { contextCodes: [] }])('reads every active course on the account when no course is named: %j', async (args) => {
    const { handlers, pagSpy } = setup([], [{ id: 1, name: 'Biology' }, { id: '2', name: 'Art' }]);
    await handlers.get('canvas_list_announcements')!(args);
    expect(pagSpy).toHaveBeenCalledTimes(2);
    const courses = new URL(pagSpy.mock.calls[0][0] as string, 'https://x');
    expect(courses.pathname).toBe('/api/v1/users/self/courses');
    expect(courses.searchParams.get('enrollment_state')).toBe('active');
    expect(courses.searchParams.getAll('state[]')).toEqual(['available']);
    const url = new URL(pagSpy.mock.calls[1][0] as string, 'https://x');
    expect(url.pathname).toBe('/api/v1/announcements');
    expect(url.searchParams.getAll('context_codes[]')).toEqual(['course_1', 'course_2']);
  });

  // Canvas refuses the WHOLE call when one listed course is not readable, and
  // it lists a date-restricted course as a bare id with this flag.
  it('leaves out a course Canvas lists as restricted by date', async () => {
    const { handlers, pagSpy } = setup([], [{ id: 1 }, { id: 2, access_restricted_by_date: true }]);
    await handlers.get('canvas_list_announcements')!({});
    const url = new URL(pagSpy.mock.calls[1][0] as string, 'https://x');
    expect(url.searchParams.getAll('context_codes[]')).toEqual(['course_1']);
  });

  it('answers empty, without asking for announcements, when the account has no active course', async () => {
    const { handlers, pagSpy } = setup();
    const full = await handlers.get('canvas_list_announcements')!({});
    expect(JSON.parse(full.content[0].text)).toEqual([]);
    const brief = await handlers.get('canvas_list_announcements')!({ view: 'brief' });
    expect(JSON.parse(brief.content[0].text).data).toEqual(['-- none']);
    for (const [path] of pagSpy.mock.calls) expect(path).toMatch(/^\/api\/v1\/users\/self\/courses/);
  });

  it('builds /api/v1/announcements with context_codes[] and active_only=true by default', async () => {
    const { handlers, pagSpy } = setup();
    await handlers.get('canvas_list_announcements')!({ contextCodes: ['course_1'] });
    const url = pagSpy.mock.calls[0][0] as string;
    expect(pagSpy).toHaveBeenCalledTimes(1);
    expect(url).toContain('/api/v1/announcements');
    expect(url).toContain('context_codes%5B%5D=course_1');
    expect(url).toContain('active_only=true');
  });

  it('threads start/end and explicit activeOnly=false', async () => {
    const { handlers, pagSpy } = setup();
    await handlers.get('canvas_list_announcements')!({
      contextCodes: ['course_1'], startDate: '2026-01-01', endDate: '2026-01-31', activeOnly: false,
    });
    const url = pagSpy.mock.calls[0][0] as string;
    expect(url).toContain('start_date=2026-01-01');
    expect(url).toContain('end_date=2026-01-31');
    expect(url).toContain('active_only=false');
  });
});

describe('view: brief', () => {
  // The date slot is the announcement's calendar day in the user's zone.
  restoreEnvAfterEach(['MCP_USER_TZ']);
  beforeEach(() => { process.env.MCP_USER_TZ = 'America/New_York'; });

  it('answers a date window with no contextCodes as one line per announcement', async () => {
    const { handlers, pagSpy } = setup([
      { title: 'Field trip Friday', posted_at: '2026-11-05T15:00:00Z', read_state: 'unread', message: '<p>Bring lunch</p>' },
      // 01:00Z on the 5th is the evening of the 4th in New York.
      { title: 'Lab moved', posted_at: '2026-11-05T01:00:00Z', read_state: 'read' },
      { title: '-- none', posted_at: null, delayed_post_at: '2026-11-03T15:00:00Z' },
    ], [{ id: 1 }]);
    const result = await handlers.get('canvas_list_announcements')!({
      view: 'brief', startDate: '2026-11-03', endDate: '2026-11-05',
    });
    const url = new URL(pagSpy.mock.calls[1][0] as string, 'https://x');
    expect(url.searchParams.get('start_date')).toBe('2026-11-03');
    // Canvas reads a bare end_date HERE as the end of that day (unlike the
    // planner), so it is sent as given.
    expect(url.searchParams.get('end_date')).toBe('2026-11-05');
    const parsed = JSON.parse(result.content[0].text) as { untrusted_content: boolean; note: string; data: string[] };
    expect(parsed.untrusted_content).toBe(true);
    expect(parsed.note).toMatch(/teachers/);
    expect(parsed.data).toEqual([
      'Field trip Friday — 2026-11-05 — unread',
      'Lab moved — 2026-11-04 — read',
      '\\-- none — 2026-11-03 — posted',
    ]);
  });

  it('still answers the other announcements when one row is not an object', async () => {
    const { handlers } = setup([null, { title: 'Lab moved', posted_at: '2026-11-05T15:00:00Z', read_state: 'read' }], [{ id: 1 }]);
    const result = await handlers.get('canvas_list_announcements')!({ view: 'brief' });
    expect(JSON.parse(result.content[0].text).data).toEqual([
      '(untitled) — no date — posted',
      'Lab moved — 2026-11-05 — read',
    ]);
  });

  it('answers no announcements with exactly the "-- none" note', async () => {
    const { handlers } = setup([], [{ id: 1 }]);
    const result = await handlers.get('canvas_list_announcements')!({ view: 'brief' });
    expect(JSON.parse(result.content[0].text).data).toEqual(['-- none']);
  });
});
