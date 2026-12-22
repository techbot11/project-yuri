import { describe, it, expect } from 'vitest';
import { SUMMARY_MAX, appendAutoApproved, buildRunPrompt, clampSummary, parseRunOutput } from './output';

const IST = 'Asia/Kolkata';
const base = {
  name: 'Inbox check', instruction: 'Check my inbox for anything urgent.', allowChanges: false,
  scheduledFor: Date.parse('2026-10-19T09:00:00+05:30'), late: false, now: Date.parse('2026-10-19T09:00:05+05:30'), tz: IST,
};

describe('parseRunOutput', () => {
  it('parses SUMMARY and DETAILS sections', () => {
    const out = parseRunOutput('SUMMARY: Two mails need you.\nDETAILS:\n- Invoice from Acme, due Friday\n- Reply to Priya');
    expect(out.summary).toBe('Two mails need you.');
    expect(out.detailsMd.startsWith('- Invoice from')).toBe(true);
  });
  it('accepts bold markers', () => {
    const out = parseRunOutput('**SUMMARY:** All quiet today.\n\n**DETAILS:**\nNothing new.');
    expect(out).toEqual({ summary: 'All quiet today.', detailsMd: 'Nothing new.' });
  });
  it('accepts markdown headings ## Summary / ## Details', () => {
    const out = parseRunOutput('## Summary\nThree PRs wait on you.\n\n## Details\n| PR | State |\n|---|---|');
    expect(out).toEqual({ summary: 'Three PRs wait on you.', detailsMd: '| PR | State |\n|---|---|' });
  });
  it('falls back to the first two sentences with markdown stripped', () => {
    const text = '**Hi.** You have 3 PRs. One is failing. More…';
    const out = parseRunOutput(text);
    expect(out.summary).toBe('Hi. You have 3 PRs.');
    expect(out.detailsMd).toBe(text);
  });
  it('strips links and code from the summary', () => {
    expect(parseRunOutput('SUMMARY: See [PR 12](https://x.y/12) and `main`.\nDETAILS:\nx').summary).toBe('See PR 12 and main.');
  });
  it("keeps a '#' that is not a heading marker", () => {
    expect(parseRunOutput('SUMMARY: PR #12 is failing.\nDETAILS:\nx').summary).toBe('PR #12 is failing.');
    expect(parseRunOutput('# Hi there. PR #12 is failing. More.').summary).toBe('Hi there. PR #12 is failing.');
  });
  it('clamps the summary to 400 chars at a word boundary', () => {
    const long = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    const out = parseRunOutput(`SUMMARY: ${long}\nDETAILS:\nx`);
    expect(out.summary.length).toBeLessThanOrEqual(SUMMARY_MAX);
    expect(out.summary.endsWith('…')).toBe(true);
    const lastWord = out.summary.slice(0, -1).split(' ').pop();
    expect(long.split(' ')).toContain(lastWord); // cut between words, never inside one
  });
  it('empty text gives empty summary and details', () => {
    expect(parseRunOutput('')).toEqual({ summary: '', detailsMd: '' });
    expect(parseRunOutput('   \n ')).toEqual({ summary: '', detailsMd: '' });
  });
});

describe('clampSummary', () => {
  it('collapses whitespace and leaves short text alone', () => {
    expect(clampSummary('  a \n b  ')).toBe('a b');
  });
  it('cuts at a word boundary and appends an ellipsis', () => {
    expect(clampSummary('alpha beta gamma', 12)).toBe('alpha beta…');
  });
});

describe('buildRunPrompt', () => {
  it('prompt for a read-only routine forbids changes', () => {
    const p = buildRunPrompt(base);
    expect(p).toContain('Do not send, post or change anything');
    expect(p).not.toContain('Not done');
    expect(p).toContain('Check my inbox for anything urgent.');
    expect(p).toContain('Inbox check');
    expect(p).toContain('SUMMARY:');
    expect(p).toContain('DETAILS:');
    expect(p).toContain('Monday 19 Oct 2026');
  });
  it('allow-mode prompt asks for a list of changes and no retries', () => {
    const p = buildRunPrompt({ ...base, allowChanges: true });
    expect(p).toContain('Only make the changes the instruction asks for.');
    expect(p).toContain('Changes made');
    expect(p).toContain('do not retry');
    expect(p).toContain('Not done');
    expect(p).not.toContain('Do not send, post or change anything');
  });
  it('allow-mode prompt says what goes through and that subagents do not', () => {
    const p = buildRunPrompt({ ...base, allowChanges: true });
    expect(p).toContain('File edits, writes to connected platforms');
    expect(p).toContain('go through without asking');
    expect(p).toContain('Shell commands are not pre-approved');
    expect(p).toContain('Do not start subagents');
  });
  it('buildRunPrompt never mentions yuri_grant', () => {
    // The run's grant is bound to its session by the daemon; the model never holds it.
    for (const allowChanges of [true, false]) {
      const p = buildRunPrompt({ ...base, allowChanges });
      expect(p).not.toContain('yuri_grant');
      expect(p).not.toMatch(/\brg_/);
    }
  });
  it('late prompt names the due time', () => {
    const p = buildRunPrompt({
      ...base, scheduledFor: Date.parse('2026-10-19T16:00:00+05:30'), now: Date.parse('2026-10-19T18:20:00+05:30'), late: true,
    });
    expect(p).toContain('due at 16:00');
    expect(p).toContain('say so in the summary');
  });
  it('an on-time prompt does not mention lateness', () => {
    expect(buildRunPrompt(base)).not.toContain('runs late');
  });
  it('says exactly how to call the connected tools, in both modes', () => {
    // On 2026-12-22 a free model was told only the two tool names: it never tried `tools.yuri`,
    // searched the disk and the web for them, and reported that no mail tools were configured.
    for (const allowChanges of [true, false]) {
      const p = buildRunPrompt({ ...base, allowChanges });
      expect(p).toContain('await tools.yuri.find_connected_tools({ query:');
      expect(p).toContain('await tools.yuri.use_connected_tool({ tool:');
      expect(p).toContain('arguments:');
      // Other agents get the same two tools directly, under a prefix.
      expect(p).toContain('mcp__yuri__');
      expect(p).toContain('not files, skills or web searches');
    }
  });
});

describe('appendAutoApproved', () => {
  it('keeps the details as they are when nothing was approved', () => {
    expect(appendAutoApproved('## Found\n- x', [])).toBe('## Found\n- x');
  });
  it('caps a long list with a count of the rest', () => {
    const out = appendAutoApproved('', Array.from({ length: 32 }, (_, i) => `edit ${i}`));
    expect(out.startsWith('## Changes Yuri approved automatically\n- edit 0\n')).toBe(true);
    expect(out).toContain('- edit 29');
    expect(out).not.toContain('- edit 30');
    expect(out.endsWith('- …and 2 more')).toBe(true);
  });
});
