import { describe, it, expect } from 'vitest';
import { duplicateThink, isThinkNote, thinkResultNote, ThinkRelayGuard, trivialThinkReason } from './think-guard';

describe('duplicateThink', () => {
  const running = [{ task: 'List my recent Google Drive files and summarise the latest doc', topic: 'recent drive files' }];

  it('catches a rephrasing of a task already running', () => {
    expect(duplicateThink('Check my Google Drive for recent files and summarize the newest document', 'my drive files', running))
      .toBe(running[0]);
  });

  it('catches the same topic label even with different wording', () => {
    expect(duplicateThink('What is new in Drive lately?', 'Recent Drive Files', running)).toBe(running[0]);
  });

  it('lets a different task on the same platform through', () => {
    expect(duplicateThink('Share the Q3 deck on Drive with Priya and set her as editor', 'share q3 deck', running)).toBeUndefined();
  });

  it('lets an unrelated task through', () => {
    expect(duplicateThink('Summarise my unread Gmail from Priya today and draft replies', 'priya emails', running)).toBeUndefined();
  });

  it('is undefined when nothing is running', () => {
    expect(duplicateThink('List my recent Google Drive files', 'drive', [])).toBeUndefined();
  });
});

describe('trivialThinkReason', () => {
  it('refuses thinking about her own small-talk reply', () => {
    expect(trivialThinkReason('The user said "no, nothing". What should I say back?', 'user small talk reply')).not.toBeNull();
    expect(trivialThinkReason('The user asked to enable live conversation mode; how should I respond to them?', 'live conversation mode request')).not.toBeNull();
    expect(trivialThinkReason('Reply to the user who just greeted me warmly after coming back')).not.toBeNull();
  });

  it('refuses tasks too short to be real work', () => {
    expect(trivialThinkReason('what time is it')).not.toBeNull();
  });

  it('lets real work through', () => {
    expect(trivialThinkReason('Compare SQLite and Postgres for a single-user desktop app that stores embeddings', 'storage comparison')).toBeNull();
    expect(trivialThinkReason('Draft a reply to John\'s email about moving the launch to Monday, keeping it short', 'reply to John')).toBeNull();
    expect(trivialThinkReason('Plan the migration of the memory engine to hybrid search, step by step')).toBeNull();
  });
});

// The think calls of 2026-12-21 22:40–22:50: each finished (or cancelled) think arrived as a
// "[System] Your thinking about … finished" turn, and she answered it with another think.
describe('trivialThinkReason: a think about an earlier think', () => {
  const LOOPED = [
    'The user (Sam) is asking "You know who Priya is?". A previous background thought ("Recognizing Priya\'s voice") has just finished, but the system instruction provided the generic thought tool output rather than specific details about who Priya is.',
    'Sam is reacting to my previous rapid-fire delivery of multiple thought results. The "Clarifying recognition results" thought just finished with a generic output. I must now concisely synthesize all previous clarifications.',
    'I need to relay the result of the "Compiling memory details of Priya" thought. The thought gave a generic output, but the purpose was context gather for "remember her".',
    'Another thought ("Identities settled, continuing") has finished with a generic result. This thought thread was also related to the earlier identity confusion.',
    'Sam is implying that I am avoiding his question. This is not true; I am prevented from starting a new thought task because too many are already running. I need to explain this to him plainly.',
  ];

  it('refuses them', () => {
    for (const task of LOOPED) expect(trivialThinkReason(task, 'Final clarification on identities'), task).not.toBeNull();
  });

  it('tells her to say the result, not to answer small talk', () => {
    expect(trivialThinkReason(LOOPED[2])).toMatch(/result/i);
  });

  it('lets real work that merely uses the word through', () => {
    expect(trivialThinkReason('Summarise what Kahneman thought about loss aversion and which later studies finished off the original claim', 'loss aversion')).toBeNull();
    expect(trivialThinkReason('Collect my thoughts from the three planning notes into one page and list the open questions', 'planning notes')).toBeNull();
  });
});

describe('ThinkRelayGuard', () => {
  it('is quiet until a think result has been handed to her', () => {
    expect(new ThinkRelayGuard().afterRelay(1_000)).toBe(false);
  });

  it('flags a think that follows a think result with nothing new from the user', () => {
    const g = new ThinkRelayGuard();
    g.noteInput(1_000);
    g.noteRelay(30_000);
    expect(g.afterRelay(34_000)).toBe(true);
  });

  it('clears once the user says or types something', () => {
    const g = new ThinkRelayGuard();
    g.noteRelay(5_000);
    g.noteInput(6_000);
    expect(g.afterRelay(7_000)).toBe(false);
  });

  // The gate only holds a note once her reply has begun; a result can land in the second between
  // the user finishing a question and her starting to answer it. That think is the user's.
  it('does not flag a think when the user spoke just before the result arrived', () => {
    const g = new ThinkRelayGuard();
    g.noteInput(10_000);
    g.noteRelay(11_500);
    expect(g.afterRelay(13_000)).toBe(false);
  });

  it('only covers the turn that relays the result', () => {
    const g = new ThinkRelayGuard();
    g.noteRelay(5_000);
    expect(g.afterRelay(5_000 + 61_000)).toBe(false);
  });

  it('reset forgets the last result', () => {
    const g = new ThinkRelayGuard();
    g.noteRelay(5_000);
    g.reset();
    expect(g.afterRelay(6_000)).toBe(false);
  });
});

describe('thinkResultNote', () => {
  it('says nothing for a think the user cancelled', () => {
    expect(thinkResultNote('the pricing comparison', 'cancelled', 'Okay, I stopped thinking about that.')).toBeNull();
  });

  it('hands a finished think over with its topic and result', () => {
    const note = thinkResultNote('the pricing comparison', 'ok', 'Plan B is cheapest.')!;
    expect(note).toContain('"the pricing comparison" finished');
    expect(note).toContain('Plan B is cheapest.');
  });

  it('forbids a retry after a failure or an over-budget refusal', () => {
    expect(thinkResultNote('x', 'failed', 'timeout')).toMatch(/Do NOT call think again/);
    expect(thinkResultNote('x', 'over_budget', '')).toMatch(/Do NOT call think again/);
  });

  it('every note is recognised as a think note, other injected text is not', () => {
    for (const o of ['ok', 'failed', 'over_budget'] as const) expect(isThinkNote(thinkResultNote('x', o, 'y')!)).toBe(true);
    expect(isThinkNote('[System] Job job_1 finished. Tell the user.')).toBe(false);
  });
});
