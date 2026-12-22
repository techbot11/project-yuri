import { formatLocalDate, formatLocalTime, localParts, systemTimeZone } from './schedule';

/** The spoken summary is capped here whatever the thinker returns; details go to the dashboard. */
export const SUMMARY_MAX = 400;

export interface RunPromptInput {
  name: string;
  instruction: string;
  allowChanges: boolean;
  scheduledFor: number;
  late: boolean;
  now: number;
  tz?: string;
}

/**
 * Where the connected platforms' tools are and the exact call for each way an agent gets them:
 * opencode runs MCP tools from inside its `execute` code tool as `tools.yuri.*`, Claude Code gets
 * them directly as `mcp__yuri__*`. The two names alone were not enough: on 2026-12-22 a free model
 * never tried `tools.yuri`, looked for them on disk and on the web, and reported that no mail or
 * calendar tools were configured.
 */
const CONNECTED_TOOLS_HOWTO = [
  'Mail, calendar and the other connected platforms are reached through two tools of the "yuri" tool server: find_connected_tools (search by what you want to do) and use_connected_tool (run a result by its full name).',
  'If you have an "execute" code tool, call them inside its code: `await tools.yuri.find_connected_tools({ query: "email" })`, then `await tools.yuri.use_connected_tool({ tool: "<full name it returned>", arguments: { ... } })`. Otherwise call them directly; their names may carry a prefix such as yuri_ or mcp__yuri__.',
  'They are not files, skills or web searches, so do not look for them on disk or online. If a call fails, give its error text in DETAILS.',
];

/** The instruction wrapped for an unattended run, with the reply format `parseRunOutput` reads. */
export function buildRunPrompt(i: RunPromptInput): string {
  const tz = i.tz ?? systemTimeZone();
  const now = localParts(i.now, tz);
  const lines = [
    `This runs unattended for the routine "${i.name}" — nobody is watching, so do not ask questions; do what you can and report.`,
    ...CONNECTED_TOOLS_HOWTO,
    `It is now ${formatLocalDate(i.now, tz)} ${now.y}, ${formatLocalTime(i.now, tz)} local time (${tz}).`,
  ];
  if (i.late) {
    lines.push(`This was due at ${formatLocalTime(i.scheduledFor, tz)} (${formatLocalDate(i.scheduledFor, tz)}) and runs late — say so in the summary.`);
  }
  if (i.allowChanges) {
    lines.push(
      'Only make the changes the instruction asks for.',
      // The run's grant is bound to its session by the daemon, so the model never holds a token.
      // Everything but shell commands and subagents goes through (plugin-routes grantCheck).
      'File edits, writes to connected platforms and other permissions this run needs go through without asking.',
      'Shell commands are not pre-approved: each one waits for the user to allow it on screen, and a decline ends the run. Avoid them unless the instruction needs one.',
      'Do not start subagents: that would wait for an approval nobody will give.',
      "List every change you made under a 'Changes made' heading in DETAILS; if a step fails, do not retry — list it under 'Not done'.",
    );
  } else {
    lines.push('Do not send, post or change anything — this run is read-only. If the instruction asks for a change, say in DETAILS what you would do instead.');
  }
  lines.push(
    '',
    'Reply in exactly this format:',
    'SUMMARY: <at most 2 short sentences for Yuri to say aloud, plain words, no markdown>',
    'DETAILS:',
    '<markdown with the full findings>',
    '',
    'The instruction:',
    i.instruction,
  );
  return lines.join('\n');
}

type Marker = { kind: 'summary' | 'details'; rest: string };

/** `SUMMARY: x`, `**SUMMARY:** x`, `## Summary` (and the same for DETAILS), any case. A plain
 *  "Summary" without a colon, bold or heading is prose, not a marker. */
function matchMarker(line: string): Marker | null {
  const heading = /^\s*#{1,6}\s*(summary|details)\s*:?\s*$/i.exec(line);
  if (heading) return { kind: heading[1].toLowerCase() as Marker['kind'], rest: '' };
  const bold = /^\s*\*\*(summary|details)\s*:?\s*\*\*\s*:?\s*(.*)$/i.exec(line);
  if (bold) return { kind: bold[1].toLowerCase() as Marker['kind'], rest: bold[2] };
  const plain = /^\s*(summary|details)\s*:\s*(.*)$/i.exec(line);
  if (plain) return { kind: plain[1].toLowerCase() as Marker['kind'], rest: plain[2] };
  return null;
}

function stripMarkdown(s: string): string {
  return s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*)/gm, '')
    .replace(/[*`]/g, '');
}

function firstSentences(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.split(/(?<=[.!?])\s+/).slice(0, n).join(' ');
}

export function clampSummary(s: string, max: number = SUMMARY_MAX): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  let cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  if (space > 0) cut = cut.slice(0, space);
  return `${cut.trimEnd()}…`;
}

/** Splits a run's reply into the spoken summary and the dashboard details. Without markers the
 *  first two sentences become the summary and the whole reply the details. */
export function parseRunOutput(text: string): { summary: string; detailsMd: string } {
  const lines = (text ?? '').split(/\r?\n/);
  let sIdx = -1, dIdx = -1;
  let sRest = '', dRest = '';
  lines.forEach((line, idx) => {
    const m = matchMarker(line);
    if (!m) return;
    if (m.kind === 'summary' && sIdx < 0 && dIdx < 0) { sIdx = idx; sRest = m.rest; }
    else if (m.kind === 'details' && dIdx < 0) { dIdx = idx; dRest = m.rest; }
  });
  const summarise = (s: string) => clampSummary(stripMarkdown(s));

  if (sIdx < 0 && dIdx < 0) {
    const whole = text.trim();
    return { summary: clampSummary(firstSentences(stripMarkdown(whole), 2)), detailsMd: whole };
  }

  const join = (from: number, to: number, first: string) =>
    [first, ...lines.slice(from + 1, to)].join('\n').trim();

  if (sIdx >= 0 && dIdx >= 0) {
    return { summary: summarise(join(sIdx, dIdx, sRest)), detailsMd: join(dIdx, lines.length, dRest) };
  }
  if (sIdx >= 0) {
    // SUMMARY with no DETAILS: the first paragraph is the summary, the rest the details.
    const body = join(sIdx, lines.length, sRest);
    const brk = body.search(/\n\s*\n/);
    if (brk < 0) return { summary: summarise(body), detailsMd: '' };
    return { summary: summarise(body.slice(0, brk)), detailsMd: body.slice(brk).trim() };
  }
  // DETAILS with no SUMMARY: summarise whatever came before it, else the details themselves.
  const before = lines.slice(0, dIdx).join('\n').trim();
  const details = join(dIdx, lines.length, dRest);
  return { summary: clampSummary(firstSentences(stripMarkdown(before || details), 2)), detailsMd: details };
}

export const AUTO_APPROVED_HEADING = '## Changes Yuri approved automatically';
const AUTO_APPROVED_MAX = 30;

/** The run's details plus a section the daemon builds from its grant: every change approved
 *  without a click. The agent's own "Changes made" stays as written; this one does not depend on it. */
export function appendAutoApproved(detailsMd: string, actions: readonly string[]): string {
  if (actions.length === 0) return detailsMd;
  const shown = actions.slice(0, AUTO_APPROVED_MAX).map((a) => `- ${a.replace(/\s+/g, ' ').trim()}`);
  if (actions.length > AUTO_APPROVED_MAX) shown.push(`- …and ${actions.length - AUTO_APPROVED_MAX} more`);
  const section = [AUTO_APPROVED_HEADING, ...shown].join('\n');
  const body = detailsMd.trim();
  return body ? `${body}\n\n${section}` : section;
}
