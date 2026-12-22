/**
 * Coalesces the system notification and the spoken "it needs your okay" note for approvals.
 * An agent that asks for several things at once used to raise one notification (and one spoken
 * note) per request; the cards on screen are grouped per asking session, and so is this: every
 * request of one group within a short window becomes ONE notification ("Claude Code needs 3
 * approvals") and at most one spoken note. The cards themselves are still broadcast at once.
 */

/** How long a group's burst collects before it is announced. Fixed from the FIRST request, so a
 *  steady trickle cannot postpone the notification forever. */
export const APPROVAL_BURST_MS = 3000;

/** Kinds that need a deliberate yes: never grouped (and never answered in bulk on screen). */
const SOLO_KINDS: ReadonlySet<string> = new Set(['routine_allow_changes', 'specialist_rights', 'destructive_shell', 'over_budget', 'harness_proposal', 'self_change']);

/**
 * Which card an approval belongs on: `who` + session, else the job the card carries; a
 * connector-broker card (`yuri-conn-`) with neither, and a deliberate-yes kind, by its own id
 * (never grouped); else `who` (Yuri's own direct-tool approvals share one card).
 * The SAME rule as the renderer's apps/desktop-ui/src/renderer/lib/approval-groups.ts (the two
 * apps share no package for UI rules). Both copies are asserted against
 * apps/desktop-ui/src/renderer/lib/approval-group-keys.fixture.ts — change all three together.
 */
export function approvalGroupKey(r: { id: string; who?: string; sessionId: string; kind?: string; job?: { id: string } }): string {
  const who = r.who ?? 'opencode';
  if (r.kind && SOLO_KINDS.has(r.kind)) return `${who}|id:${r.id}`;
  if (r.sessionId) return `${who}|s:${r.sessionId}`;
  if (r.job?.id) return `${who}|j:${r.job.id}`;
  if (r.id.startsWith('yuri-conn-')) return `${who}|id:${r.id}`;
  return who;
}

export interface BurstItem {
  /** The permission request id (its card). */
  id: string;
  /** approvalGroupKey of the request. */
  key: string;
  /** Who is asking, as the notification names it ("claude job ab12", "Yuri"). */
  who: string;
  action: string;
  target?: string;
  /** Whether this request alone would have been spoken (the job/think is stalled on it). */
  speak?: boolean;
  /** The owner's voice may answer this one (a specialist's card, with voice approvals set up). */
  voice?: boolean;
}

export interface BurstFlush {
  key: string;
  who: string;
  /** Still-pending requests of the burst, oldest first. Never empty. */
  items: BurstItem[];
}

interface BurstDeps {
  windowMs?: number;
  /** Requests answered before the window closed are left out (and an all-answered burst is silent). */
  isPending(id: string): boolean;
  flush(b: BurstFlush): void;
}

export class ApprovalBurst {
  private readonly open = new Map<string, { items: BurstItem[]; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly deps: BurstDeps) {}

  add(item: BurstItem): void {
    const cur = this.open.get(item.key);
    if (cur) {
      if (!cur.items.some((i) => i.id === item.id)) cur.items.push(item);
      return;
    }
    const timer = setTimeout(() => this.flush(item.key), this.deps.windowMs ?? APPROVAL_BURST_MS);
    timer.unref?.();
    this.open.set(item.key, { items: [item], timer });
  }

  /** Daemon shutdown: nothing waiting is announced. */
  stop(): void {
    for (const b of this.open.values()) clearTimeout(b.timer);
    this.open.clear();
  }

  private flush(key: string): void {
    const b = this.open.get(key);
    this.open.delete(key);
    if (!b) return;
    const items = b.items.filter((i) => this.deps.isPending(i.id));
    if (items.length === 0) return;
    this.deps.flush({ key, who: items[0].who, items });
  }
}

export function burstNotification(b: BurstFlush): { title: string; body: string } {
  if (b.items.length === 1) return { title: 'Yuri — approval needed', body: `${b.who} ${b.items[0].action}` };
  return { title: 'Yuri — approvals needed', body: `${b.who} needs ${b.items.length} approvals` };
}

/** The one spoken note for a burst, or null when none of its requests is a spoken kind. */
export function burstSpeech(b: BurstFlush): string | null {
  if (!b.items.some((i) => i.speak)) return null;
  const first = b.items[0];
  const what = `it ${first.action}${first.target ? ` (${first.target.slice(0, 200)})` : ''}`;
  // Only when EVERY request of the burst can be answered by voice: one that needs a click must not be promised.
  const voice = b.items.every((i) => i.voice);
  const own = 'Never answer it on your own: call answer_approval only after the user says so.';
  if (b.items.length === 1) {
    return `[System] ${b.who} is paused waiting for the user's approval: ${what}. ` + (voice
      ? `Tell the user in ONE short sentence what it wants and that they can say approve or deny, or use the card. ${own}`
      : 'Tell the user in ONE short sentence that it needs their approval on screen. Do not answer it yourself.');
  }
  return `[System] ${b.who} is paused waiting for the user's approval on ${b.items.length} requests (the first: ${what}). ` + (voice
    ? `Tell the user in ONE short sentence that it needs ${b.items.length} approvals, which they can answer one at a time by saying approve or deny, or all on the card. ${own}`
    : `Tell the user in ONE short sentence that it needs ${b.items.length} approvals on screen, grouped in one card. Do not answer it yourself.`);
}
