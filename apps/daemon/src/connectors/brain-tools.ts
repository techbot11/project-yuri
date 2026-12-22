// apps/daemon/src/connectors/brain-tools.ts
//
// Yuri's own tools (the `yuri` opencode plugin's set) served as MCP tools to her CLI-brain runs
// (Claude Code, agy) on the loopback endpoint. Each call goes through the SAME handler table as
// /plugin/* (plugin-routes.ts): same argument checks, same refusals, same summary guard. The
// caller is the run behind the bearer; a model-supplied `sessionID` (or any other identity-shaped
// argument) is overwritten, never trusted.

import { handlePluginCall, type PluginHandlers } from './plugin-routes';
import type { BrainRun } from '../brain/runs';

export interface McpTool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean };
}
export interface McpResult { text: string; isError: boolean }

const str = (description: string) => ({ type: 'string', description });

interface BrainToolDef extends McpTool {
  method: string;
  /** Picks the fields the method reads, so stray arguments never reach it. */
  body(args: Record<string, unknown>): Record<string, unknown>;
}

const DEFS: BrainToolDef[] = [
  {
    name: 'yuri_recall',
    description: "Search Yuri's memory of the user (facts, preferences, past conversations) for a topic.",
    inputSchema: { type: 'object', properties: { query: str('What to look up.') }, required: ['query'] },
    annotations: { readOnlyHint: true },
    method: 'recall',
    body: (a) => ({ query: a.query }),
  },
  {
    name: 'yuri_what_happened',
    description: "What the user was doing around a time, from Yuri's local awareness timeline (apps and documents in focus, their agent sessions, screen notes). Local data only. Give `at` for a moment, or `from`/`to` for a range (ISO 8601, local time); neither = the last 90 minutes. `query` filters by app, document or text.",
    inputSchema: {
      type: 'object',
      properties: {
        at: str('A moment, e.g. 2026-11-02T15:00.'),
        from: str('Range start, ISO 8601.'),
        to: str('Range end, ISO 8601 (default now).'),
        query: str('Only rows mentioning this app, document or text.'),
      },
    },
    annotations: { readOnlyHint: true },
    method: 'what_happened',
    body: (a) => ({ at: a.at, from: a.from, to: a.to, query: a.query }),
  },
  {
    name: 'yuri_remember',
    description: "Save one durable thing about the user to Yuri's memory. Not for reminders or scheduled requests (use a routine).",
    inputSchema: {
      type: 'object',
      properties: {
        content: str('The fact, preference or task, in one sentence.'),
        type: { type: 'string', enum: ['fact', 'preference', 'task'], description: 'What kind of memory it is.' },
      },
      required: ['content', 'type'],
    },
    annotations: { readOnlyHint: false },
    method: 'remember',
    body: (a) => ({ content: a.content, type: a.type }),
  },
  {
    name: 'yuri_learn',
    description: "Record one lesson for yourself: a corrected way of doing something the user wants (\"Deploy with pnpm, not npm.\"). One imperative sentence. It joins your What I've learned notes; the user can see and delete it.",
    inputSchema: { type: 'object', properties: { text: str('The lesson, one imperative sentence.') }, required: ['text'] },
    annotations: { readOnlyHint: false },
    method: 'learn',
    body: (a) => ({ text: a.text }),
  },
  {
    name: 'yuri_self_edit',
    description: "Edit your own playbook (playbook.md), one '## section' at a time. A new section is added at once (the user can undo it); rewriting an existing section asks the user on screen first. Only the playbook — never identity, policy, people or the vault.",
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', enum: ['playbook'], description: 'Always "playbook".' },
        section: str('The section heading, without ##.'),
        content: str('The whole body of that section (no # or ## headings).'),
      },
      required: ['file', 'section', 'content'],
    },
    annotations: { readOnlyHint: false },
    method: 'self_edit',
    body: (a) => ({ file: a.file, section: a.section, content: a.content }),
  },
  {
    name: 'yuri_person',
    description: 'Look up what Yuri knows about a person by name.',
    inputSchema: { type: 'object', properties: { name: str("The person's name.") }, required: ['name'] },
    annotations: { readOnlyHint: true },
    method: 'person',
    body: (a) => ({ name: a.name }),
  },
  {
    name: 'yuri_notes_search',
    description: "Search the user's notes (Yuri's memory vault and project notes).",
    inputSchema: { type: 'object', properties: { query: str('What to search for.') }, required: ['query'] },
    annotations: { readOnlyHint: true },
    method: 'notes.search',
    body: (a) => ({ query: a.query }),
  },
  {
    name: 'yuri_note_read',
    description: 'Read one note by the path yuri_notes_search returned.',
    inputSchema: { type: 'object', properties: { path: str('The note path from yuri_notes_search.') }, required: ['path'] },
    annotations: { readOnlyHint: true },
    method: 'note.read',
    body: (a) => ({ path: a.path }),
  },
  {
    name: 'yuri_note_update',
    description: 'Append bullet points to a note.',
    inputSchema: {
      type: 'object',
      properties: {
        path: str('The note path from yuri_notes_search.'),
        bullets: { type: 'array', items: { type: 'string' }, description: 'Bullets to add, one line each.' },
      },
      required: ['path', 'bullets'],
    },
    annotations: { readOnlyHint: false },
    method: 'note.update',
    body: (a) => ({ path: a.path, bullets: a.bullets }),
  },
  {
    name: 'yuri_notify',
    description: 'Show the user a short notification from this task. Use sparingly.',
    inputSchema: { type: 'object', properties: { message: str('One or two sentences.') }, required: ['message'] },
    annotations: { readOnlyHint: false },
    method: 'notify',
    body: (a) => ({ message: a.message }),
  },
  {
    name: 'yuri_ask_user',
    description: 'Ask the user one question and wait for the answer (up to 5 minutes). Only when you cannot go on without it.',
    inputSchema: {
      type: 'object',
      properties: {
        question: str('One short question.'),
        options: { type: 'array', items: { type: 'string' }, description: 'Optional choices to offer.' },
      },
      required: ['question'],
    },
    annotations: { readOnlyHint: false },
    method: 'ask',
    body: (a) => ({ question: a.question, ...(Array.isArray(a.options) ? { options: a.options } : {}) }),
  },
  {
    name: 'yuri_delegate',
    description: 'Hand a task to Claude Code or Antigravity and wait for its result, or hand it to a named specialist and return while that specialist works. Only use a raw worker when the user named it for this task.',
    inputSchema: {
      type: 'object',
      properties: {
        worker: { type: 'string', enum: ['claude', 'antigravity'], description: 'The worker the user named.' },
        task: str('What the worker should do, self-contained.'),
        directory: str("Absolute directory to work in (defaults to this task's)."),
        specialist: str('The named specialist from Yuri’s roster.'),
      },
      required: ['task'],
    },
    annotations: { readOnlyHint: false },
    method: 'delegate',
    body: (a) => ({
      ...(typeof a.worker === 'string' && a.worker ? { worker: a.worker } : {}),
      task: a.task,
      ...(typeof a.directory === 'string' && a.directory ? { directory: a.directory } : {}),
      ...(typeof a.specialist === 'string' && a.specialist ? { specialist: a.specialist } : {}),
    }),
  },
  {
    name: 'yuri_specialist_create',
    description: "Create a specialist on Yuri's roster. Permission defaults to read-only (or ask first); edits asks the user on screen.",
    inputSchema: {
      type: 'object',
      properties: {
        name: str('Specialist name.'),
        goodAt: str('One line: what it is good at, which Yuri reads to pick it.'),
        instructions: str('Instructions / role prompt for how it works.'),
        agent: { type: 'string', enum: ['claude', 'opencode', 'agy'], description: 'Brain agent.' },
        model: str('Model ID to pin.'),
        effort: { type: 'string', enum: ['default', 'low', 'medium', 'high', 'max'], description: 'Reasoning effort.' },
        permission: { type: 'string', enum: ['readonly', 'ask', 'edits'], description: 'Permission level.' },
        autoMode: { type: 'boolean', description: 'Auto mode: safe read-only commands run without asking and Yuri decides other commands. Off by default; on asks the user on screen. Only when the user asked for it.' },
        folders: { type: 'array', items: { type: 'string' }, description: 'Allowed absolute folders.' },
        connectors: { type: 'array', items: { type: 'string' }, description: 'Allowed connector IDs.' },
        skills: { type: 'array', items: { type: 'string' }, description: 'Skills.' },
        reason: str('Why this specialist was created.'),
      },
      required: ['name', 'goodAt', 'instructions'],
    },
    annotations: { readOnlyHint: false },
    method: 'specialist.create',
    body: (a) => ({ ...a }),
  },
  {
    name: 'yuri_specialist_update',
    description: "Update an existing specialist on Yuri's roster by id or name.",
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Specialist ID or exact name.'),
        name: str('Specialist name.'),
        goodAt: str('What it is good at.'),
        instructions: str('Instructions.'),
        agent: { type: 'string', enum: ['claude', 'opencode', 'agy'] },
        model: str('Model ID.'),
        effort: { type: 'string', enum: ['default', 'low', 'medium', 'high', 'max'] },
        permission: { type: 'string', enum: ['readonly', 'ask', 'edits'] },
        autoMode: { type: 'boolean', description: 'Turn auto mode on (asks the user on screen) or off. Only when the user asked for it.' },
        folders: { type: 'array', items: { type: 'string' } },
        connectors: { type: 'array', items: { type: 'string' } },
        skills: { type: 'array', items: { type: 'string' } },
        reason: str('Reason for updating.'),
      },
      required: ['id'],
    },
    annotations: { readOnlyHint: false },
    method: 'specialist.update',
    body: (a) => ({ ...a }),
  },
  {
    name: 'yuri_specialist_retire',
    description: "Retire (disable) a specialist on Yuri's roster.",
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Specialist ID or exact name.'),
        reason: str('Reason for retiring.'),
      },
      required: ['id'],
    },
    annotations: { readOnlyHint: false },
    method: 'specialist.retire',
    body: (a) => ({ ...a }),
  },
];

const BY_NAME = new Map(DEFS.map((d) => [d.name, d]));

export const BRAIN_TOOLS: McpTool[] = DEFS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations }));
export const isBrainTool = (name: string): boolean => BY_NAME.has(name);

// No value is no text: JSON.stringify('') would show the model a literal "".
const asText = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

export async function callBrainTool(
  name: string, args: Record<string, unknown>, run: BrainRun, h: PluginHandlers, signal?: AbortSignal,
): Promise<McpResult> {
  const def = BY_NAME.get(name);
  if (!def) return { text: `Unknown tool "${name}".`, isError: true };
  // The methods require a session; a run's handlers ignore it and answer from the run itself.
  const body = { ...def.body(args), sessionID: run.sessionId || `brain_${run.id}` };
  const out = await handlePluginCall(def.method, body, h.forRun(run), signal);
  const json = out.json as { value?: unknown; error?: string };
  return out.status === 200 ? { text: asText(json.value), isError: false } : { text: json.error ?? 'Yuri could not do that.', isError: true };
}
