// The served surface against the fleet contracts (annotations, `_meta.mint`
// context-group hints, the manifest roster), read off `tools/list` — what a
// client sees — via the mcp-utils `/test` kit. The kit checks the RULES; the
// intent table, the canonical picks and the single-write assertion below are
// this server's DECISIONS.
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  annotationProblems,
  checkManifestRoster,
  expectMintHintContract,
  listRegisteredTools,
  mintHintReport,
} from '@chrischall/mcp-utils/test';
import type { CanvasClient } from '../src/client.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import { registerProfileTools } from '../src/tools/profile.js';
import { registerObserveeTools } from '../src/tools/observees.js';
import { registerCourseTools } from '../src/tools/courses.js';
import { registerAssignmentTools } from '../src/tools/assignments.js';
import { registerSubmissionTools } from '../src/tools/submissions.js';
import { registerGradeTools } from '../src/tools/grades.js';
import { registerCalendarTools } from '../src/tools/calendar.js';
import { registerPlannerTools } from '../src/tools/planner.js';
import { registerAnnouncementTools } from '../src/tools/announcements.js';
import { registerConversationTools } from '../src/tools/conversations.js';
import { registerDiscussionTools } from '../src/tools/discussions.js';
import { registerFileTools } from '../src/tools/files.js';

const ROOT = join(import.meta.dirname, '..');

/** Every registrar index.ts runs; registration never touches the client. */
const served = () => {
  const client = {} as CanvasClient;
  return listRegisteredTools([
    (server) => registerHealthcheckTools(server, { resolved: null, configError: null, client: null }),
    ...[
      registerProfileTools, registerObserveeTools, registerCourseTools, registerAssignmentTools,
      registerSubmissionTools, registerGradeTools, registerCalendarTools, registerPlannerTools,
      registerAnnouncementTools, registerConversationTools, registerDiscussionTools, registerFileTools,
    ].map((register) => (server: Parameters<typeof register>[0]) => register(server, client)),
  ]);
};

/** The intent every tool declares — this table is the decision. */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  lookup: [
    'canvas_get_conversation', 'canvas_get_course', 'canvas_get_profile', 'canvas_get_submission',
    'canvas_list_assignments', 'canvas_list_conversations', 'canvas_list_course_files', 'canvas_list_courses',
    'canvas_list_discussion_topics', 'canvas_list_enrollments', 'canvas_list_observees',
    'canvas_list_recent_submissions',
  ],
  other: ['canvas_download_file'],
  'whats-due': ['canvas_list_missing_submissions', 'canvas_list_planner_items'],
  'whats-new': ['canvas_list_announcements'],
  'whats-on': ['canvas_list_calendar_events', 'canvas_list_upcoming_events'],
};

const sorted = (r: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, [...v].sort()]));

describe('annotations', () => {
  it('meets the fleet annotation rules on every served tool', async () => {
    expect(annotationProblems(await served())).toEqual([]);
  });

  it('marks every tool open-world (each one talks to the Canvas instance)', async () => {
    expect((await served()).filter((t) => t.annotations?.openWorldHint !== true).map((t) => t.name)).toEqual([]);
  });

  it('keeps canvas_download_file the only write, and destructive', async () => {
    // It writes to local disk and, with overwrite: true, replaces an existing
    // file — nothing in this tool set can restore what it replaced.
    const writes = (await served()).filter((t) => t.annotations?.readOnlyHint !== true);
    expect(writes.map((t) => [t.name, t.annotations?.destructiveHint])).toEqual([['canvas_download_file', true]]);
  });
});

describe('_meta.mint context-group hints', () => {
  it('meets the mcp-host hint contract, all in the school domain', async () => {
    expectMintHintContract(await served(), { prefix: 'canvas', domain: 'school' });
  });

  it('declares the intended intent for every tool', async () => {
    expect(sorted(mintHintReport(await served(), { prefix: 'canvas' }).byIntent)).toEqual(sorted(EXPECTED_BY_INTENT));
  });

  it('marks exactly two tools canonical: the planner for whats-due, announcements for whats-new', async () => {
    expect(mintHintReport(await served(), { prefix: 'canvas' }).canonical.sort()).toEqual([
      'canvas_list_announcements',
      'canvas_list_planner_items',
    ]);
  });

  it('gives the planner its subject, range and aliases', async () => {
    const planner = (await served()).find((t) => t.name === 'canvas_list_planner_items');
    expect(planner?._meta?.mint).toEqual({
      domain: 'school',
      intent: 'whats-due',
      canonical: true,
      subject: 'observeeId',
      when: { start: 'startDate', end: 'endDate' },
      aliases: ['homework', 'assignments', 'due', 'kids', 'school'],
    });
  });

  it('gives announcements their range and aliases', async () => {
    const tool = (await served()).find((t) => t.name === 'canvas_list_announcements');
    expect(tool?._meta?.mint).toEqual({
      domain: 'school',
      intent: 'whats-new',
      canonical: true,
      when: { start: 'startDate', end: 'endDate' },
      aliases: ['teacher', 'announcements', 'news'],
    });
  });

  // A host calls a canonical read with only `view: "brief"`, the `when` range
  // and the `subject` label, so anything else required makes every call fail.
  it('keeps every canonical read answerable from its hints alone', async () => {
    const canonical = (await served()).filter((t) => (t._meta?.mint as { canonical?: boolean } | undefined)?.canonical);
    expect(canonical).toHaveLength(2);
    for (const tool of canonical) {
      const hint = tool._meta!.mint as { subject?: string; when?: { start: string; end: string } };
      const schema = tool.inputSchema as { properties: Record<string, { enum?: string[] }>; required?: string[] };
      expect(schema.properties.view.enum, tool.name).toContain('brief');
      const filled = ['view', hint.subject, hint.when?.start, hint.when?.end];
      expect((schema.required ?? []).filter((r) => !filled.includes(r)), tool.name).toEqual([]);
    }
  });

  it('leaves the mcp-utils healthcheck un-hinted (a hint-less tool joins no group)', async () => {
    const unhinted = (await served()).filter((t) => !t._meta?.mint).map((t) => t.name);
    expect(unhinted).toEqual(['canvas_healthcheck']);
  });
});

describe('manifest.json roster', () => {
  it('lists exactly the served tools', async () => {
    expect(checkManifestRoster({ root: ROOT, registered: await served() })).toEqual([]);
  });
});
