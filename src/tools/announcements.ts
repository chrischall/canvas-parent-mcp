import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { CanvasClient } from '../client.js';
import { asRecord, briefDate, briefLine, briefResult, firstString, isBriefView } from '@chrischall/mcp-utils';
import { buildPath, schoolMeta } from './_shared.js';
import { viewArg, viewResponse } from '../view.js';

const argsSchema = z.object({
  contextCodes: z.array(z.string()).optional().describe(
    'Array like ["course_123", "course_456"]. Omit for every active course on the account (an observer\'s are the observed students\' courses).',
  ),
  startDate: z.string().optional().describe(
    'Start of the window, inclusive: YYYY-MM-DD or an ISO 8601 timestamp. Canvas defaults to 14 days ago.',
  ),
  endDate: z.string().optional().describe(
    'End of the window, inclusive: YYYY-MM-DD includes that whole day; an ISO 8601 timestamp is used as given.',
  ),
  activeOnly: z.boolean().optional(),
  view: viewArg({ html: true, brief: true }),
});

const TEACHERS_WROTE = 'Announcement titles are written by teachers and the school.';

/**
 * One announcement as one brief line: its title, the day it was posted in the
 * user's zone, and whether the user has read it (`posted` when Canvas does not
 * say).
 */
function announcementLine(item: unknown): string {
  const it = asRecord(item) ?? {};
  return briefLine({
    title: firstString(it.title),
    date: briefDate(firstString(it.posted_at, it.delayed_post_at)),
    status: firstString(it.read_state) ?? 'posted',
  });
}

/**
 * The context codes of every active course the signed-in user is enrolled in.
 * An observer is enrolled in the courses of the students they observe, so for
 * a parent these are the children's courses. Read from the caller's own
 * enrollments because Canvas refuses the WHOLE announcements call when the
 * caller may not read one of the courses; a date-restricted course, which
 * Canvas lists as a bare id, is left out for the same reason.
 */
async function activeCourseCodes(client: CanvasClient): Promise<string[]> {
  const courses = await client.requestPaginated<unknown>(buildPath('/api/v1/users/self/courses', {
    enrollment_state: 'active',
    'state[]': 'available',
  }));
  return courses.flatMap((row) => {
    const course = asRecord(row);
    return course?.id === undefined || course.access_restricted_by_date === true ? [] : [`course_${String(course.id)}`];
  });
}

export function registerAnnouncementTools(server: McpServer, client: CanvasClient): void {
  server.registerTool('canvas_list_announcements', {
    description: "List course announcements. Covers every active course on the account (for an observer, the observed students' courses) unless `contextCodes` names some (e.g. [\"course_123\"]). Defaults to active-only.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    _meta: schoolMeta('whats-new', {
      canonical: true,
      when: { start: 'startDate', end: 'endDate' },
      aliases: ['teacher', 'announcements', 'news'],
    }),
    inputSchema: argsSchema,
  }, async (rawArgs) => {
    const args = argsSchema.parse(rawArgs);
    const contextCodes = args.contextCodes?.length ? args.contextCodes : await activeCourseCodes(client);
    // Canvas answers 400 to no codes at all; no courses means no announcements.
    const data = contextCodes.length === 0 ? [] : await client.requestPaginated(buildPath('/api/v1/announcements', {
      'context_codes[]': contextCodes,
      start_date: args.startDate,
      // Sent as given: unlike the planner, Canvas reads a bare date here as the end of that day.
      end_date: args.endDate,
      active_only: args.activeOnly ?? true,
    }));
    if (isBriefView(args.view)) {
      return briefResult(data.map(announcementLine), { whoWrote: TEACHERS_WROTE });
    }
    return viewResponse(args.view, data, { html: true });
  });
}
