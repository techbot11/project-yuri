// apps/daemon/src/brain/think-guard.ts
//
// `think` is for hard work, and its description says so in plain words — yet the
// voice model still reaches for it to decide how to answer small talk ("user small
// talk reply"). Each such call costs a thinker round-trip, delays the reply by
// seconds, and lands as an extra spoken turn after she has already answered, so
// the user hears her repeat herself. Prompt text alone did not stop it; this does.
//
// Deliberately narrow: it only refuses a think that is plainly about producing
// her own conversational reply, about one of her own thoughts, or that is too
// short to be real work.

/** Words that say nothing about WHAT a task is. */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'from', 'with', 'my', 'me', 'i', 'it', 'its',
  'is', 'are', 'be', 'what', 'whats', 'which', 'that', 'this', 'please', 'can', 'could', 'you', 'your', 'all',
  'any', 'some', 'check', 'find', 'list', 'show', 'get', 'tell', 'look', 'up', 'about', 'new', 'latest',
  'newest', 'recent', 'lately', 'now', 'today', 'google',
]);

/** Content words, lightly normalised so "summarise"/"summarize" and "files"/"file" match. */
function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOPWORDS.has(raw)) continue;
    let w = raw.replace(/is(e|ed|es|ing)$/, 'iz$1');
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
    out.add(w);
  }
  return out;
}

const normTopic = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * A running think this one repeats, if any. The exact-text check in server.ts missed
 * rephrasings: the voice model asks again in new words while the first is still
 * working (each a full multi-step thinker run). Same topic label, or most of the
 * shorter task's content words shared (≥ 3 of them), counts as the same task.
 */
export function duplicateThink<T extends { task: string; topic: string }>(
  task: string, topic: string, running: readonly T[],
): T | undefined {
  const words = contentWords(task);
  const topicKey = normTopic(topic);
  return running.find((r) => {
    if (topicKey && normTopic(r.topic) === topicKey) return true;
    const other = contentWords(r.task);
    let shared = 0;
    for (const w of words) if (other.has(w)) shared++;
    const smaller = Math.min(words.size, other.size);
    return shared >= 3 && smaller > 0 && shared / smaller >= 0.6;
  });
}

/** Topics/tasks that are about her own reply, not about a problem. */
const META_REPLY = [
  /\bsmall\s*talk\b/i,
  /\bchit-?chat\b/i,
  /\b(greeting|pleasantr(y|ies)|banter)\b/i,
  /\bhow (should|do|can|would) i (respond|reply|answer)\b/i,
  /\b(respond|reply|answer) to the user\b/i,
  /\buser'?s? (reply|response|request|message|greeting)\b/i,
  /\bwhat (should|do) i say\b/i,
];

/**
 * Tasks that are about one of her OWN thoughts: a result that just arrived, a cancelled or
 * running one, or the three-at-once cap. Each finished think reaches her as a new turn, and
 * she answered those turns with another think ("a background thought just finished with a
 * generic result, I need to synthesize…"), which then finished and did it again.
 */
const ABOUT_A_THOUGHT = [
  /\bbackground thoughts?\b/i,
  /\bthought\b[^.\n]{0,60}\b(?:just|has|have)\s+(?:just\s+)?(?:finished|completed)\b/i,
  /\b(?:generic|thought tool) (?:result|output)\b/i,
  /\brelay (?:the|this|that|its) (?:result|answer|thought)\b/i,
  /\bstart(?:ing)? (?:a |another )?(?:new )?thought\b/i,
];

const SAY_THE_RESULT =
  'Not a job for think — that thought\'s result is already the answer. Say it to the user once, in your own words, and stop. Never call think about a finished, cancelled or running thought; start one only when the user asks for something new.';

/** Fewer words than this is a question she can answer in a breath. */
const MIN_TASK_WORDS = 6;

/**
 * Why this think call should not run, or null when it may. The reason is
 * returned to her as the tool's error, so it tells her what to do instead.
 */
export function trivialThinkReason(task: string, topic?: string): string | null {
  const text = `${topic ?? ''} ${task}`;
  if (ABOUT_A_THOUGHT.some((re) => re.test(text))) return SAY_THE_RESULT;
  const words = task.trim().split(/\s+/).filter(Boolean).length;
  if (META_REPLY.some((re) => re.test(text)) || words < MIN_TASK_WORDS) {
    return 'Not a job for think — it is only for hard analysis, research or planning. Answer the user directly, in your own words, right now, in one or two sentences. Do not call think again for this.';
  }
  return null;
}

/** A think started right after a think result, with nothing new from the user: refused with this. */
export const AFTER_RELAY_REFUSAL =
  'Not started — you were just handed a thought\'s result and the user has asked nothing new. Say that result to the user once, in your own words, and stop. Start a new think only when the user asks for one.';

/** How long after a think result is handed over a new think still counts as an answer to it. */
const RELAY_WINDOW_MS = 60_000;
/** The user spoke this shortly before the result landed: she has not answered them yet, so a think is theirs. */
const PENDING_REQUEST_MS = 5_000;

/**
 * Tells a think the user asked for from one she starts in reply to a think result. The server
 * notes every think note sent into the session (`noteRelay`) and everything else that reaches
 * her — the user's speech, typed text, any other injected note (`noteInput`). A think call while
 * the newest of those is a think note has no request behind it.
 */
export class ThinkRelayGuard {
  private relayAt = 0;
  private inputAt = 0;

  noteRelay(now: number): void { this.relayAt = now; }
  noteInput(now: number): void { this.inputAt = now; }
  reset(): void { this.relayAt = 0; this.inputAt = 0; }

  afterRelay(now: number): boolean {
    return this.relayAt > 0 && this.relayAt - this.inputAt > PENDING_REQUEST_MS && now - this.relayAt <= RELAY_WINDOW_MS;
  }
}

export type ThinkOutcome = 'ok' | 'failed' | 'over_budget' | 'cancelled';

const THINK_NOTE_STARTS = ['[System] Your thinking about "', '[System] You did not start thinking about "'];

/** True for a note built by `thinkResultNote` (what `ThinkRelayGuard.noteRelay` is for). */
export function isThinkNote(text: string): boolean {
  return THINK_NOTE_STARTS.some((start) => text.startsWith(start));
}

/**
 * What she is told when a think ends, or null to tell her nothing. A think the user cancelled
 * on screen is null: its text ("Okay, I stopped thinking about that.") was handed over as a
 * finished result to relay, and she started another think to make sense of it.
 */
export function thinkResultNote(topic: string, outcome: ThinkOutcome, text: string): string | null {
  switch (outcome) {
    case 'cancelled':
      return null;
    case 'over_budget':
      return `[System] You did not start thinking about "${topic}": the user is over today's spending budget and did not approve starting it on screen. Tell the user in ONE short sentence. Do NOT call think again for it unless they ask.`;
    case 'failed':
      return `[System] Your thinking about "${topic}" did NOT complete (it timed out or errored). Details: ${text}\n\nBriefly tell the user that this one didn't finish, name what it was about, and ASK whether they want you to retry or take a different approach. Do NOT call think again for it unless they say yes.`;
    default:
      // Labelled so she says "about <topic>: ..." — with several thoughts in
      // flight, an unlabelled answer is what made her replies confusing.
      return `[System] Your thinking about "${topic}" finished. Result:\n\n${text}\n\nRelay this to the user ONCE, in your own voice, making clear which question it answers. Do not repeat anything you have already told them, and do NOT call think about this result.`;
  }
}
