import type { DecisionKind, PolicyRule, SpecialistDecisionStore } from '@yuri/memory-engine';
import type { PermissionReply, PermissionRequest } from '../brain/permissions';
import type { JudgeRequest } from './hard-lines';

/**
 * "Always" on a specialist's permission card. The user asked for it on every card, dangerous actions included
 * (2026-12-22): what they always allow is saved as a GRANT for that one specialist and is honoured before the
 * hard lines. So a grant is exact on purpose: this command, this file or this tool, nothing appended. It is a
 * row in `specialist_policy` with source `card_always`, kept out of rule matching (`rulesFor`), listed under the
 * specialist in Team → Specialists and deleted there, after which the next run asks again.
 *
 * It never goes to the agent's own store: opencode's "always" saves `git push *` for the whole project, for every
 * session in it, and nothing of Yuri's is asked again.
 */
export interface CardGrant { kind: DecisionKind; pattern: string }
export const GRANT_SOURCE = 'card_always' as const;
/** Longer than a card can show in full: not remembered (it would be a grant nobody read). */
const GRANT_MAX = 1000;

/** What "Always" would allow for this ask, or null when it cannot be remembered (a sub-agent: its child runs are not covered). */
export function grantFor(request: JudgeRequest): CardGrant | null {
  if (request.kind === 'subagent') return null;
  const pattern = request.target.trim();
  return pattern && pattern.length <= GRANT_MAX ? { kind: request.kind, pattern } : null;
}

export function hasGrant(rules: readonly PolicyRule[], specialistId: string, grant: CardGrant): boolean {
  return rules.some((rule) => (rule.source as string) === GRANT_SOURCE && rule.specialistId === specialistId
    && rule.decision === 'allow' && rule.kind === grant.kind && rule.pattern === grant.pattern);
}

/** Saves a grant once; null when the specialist already has it. */
export function rememberGrant(store: Pick<SpecialistDecisionStore, 'rules' | 'addRule'>, specialistId: string, grant: CardGrant): PolicyRule | null {
  if (hasGrant(store.rules(), specialistId, grant)) return null;
  return store.addRule({ kind: grant.kind, pattern: grant.pattern, decision: 'allow', source: GRANT_SOURCE as PolicyRule['source'], specialistId });
}

const ASK_TTL_MS = 5 * 60_000;

/**
 * opencode raises a specialist's card itself, right after Yuri's judgment said "ask". This pairs the two (same
 * session, same resources) so the card offers Yuri's grant in place of opencode's project-wide pattern, and an
 * "always" answer is sent to opencode as "once" while the grant is saved here.
 */
export class OpencodeCardGrants {
  private readonly asks = new Map<string, { specialistId: string; grant: CardGrant | null; at: number }>();
  private readonly cards = new Map<string, { specialistId: string; grant: CardGrant | null }>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  private key(sessionId: string, resources: readonly string[]): string {
    return `${sessionId}\0${resources.join('\n')}`;
  }

  /** The judgment sent this ask to the user. Two judgments for one ask (several candidate commands) remember nothing. */
  noteAsk(sessionId: string, resources: readonly string[], specialistId: string, grant: CardGrant | null): void {
    const t = this.now();
    for (const [key, ask] of this.asks) if (t - ask.at > ASK_TTL_MS) this.asks.delete(key);
    const key = this.key(sessionId, resources);
    const earlier = this.asks.get(key);
    const same = !earlier || (earlier.grant?.kind === grant?.kind && earlier.grant?.pattern === grant?.pattern);
    this.asks.set(key, { specialistId, grant: same ? grant : null, at: t });
  }

  /** The card to show: a specialist's gets Yuri's grant (or no Always); any other is returned untouched. */
  card(request: PermissionRequest): PermissionRequest {
    const key = this.key(request.sessionId, request.patterns);
    const ask = this.asks.get(key);
    if (!ask || this.now() - ask.at > ASK_TTL_MS) return request;
    this.asks.delete(key);
    this.cards.set(request.id, { specialistId: ask.specialistId, grant: ask.grant });
    return this.view(request);
  }

  /** The same card as it was first shown, for a window that joins while it is still waiting. */
  view(request: PermissionRequest): PermissionRequest {
    const card = this.cards.get(request.id);
    return card ? { ...request, always: card.grant ? [card.grant.pattern] : [], canAlways: !!card.grant } : request;
  }

  /** What to send opencode for this answer, and what to remember. A card this did not shape passes through. */
  reply(id: string, reply: PermissionReply): { reply: PermissionReply; remember?: { specialistId: string; grant: CardGrant } } {
    const card = this.cards.get(id);
    if (!card) return { reply };
    this.cards.delete(id);
    if (reply !== 'always') return { reply };
    return card.grant ? { reply: 'once', remember: { specialistId: card.specialistId, grant: card.grant } } : { reply: 'once' };
  }

  /** The card went away unanswered (expired, answered in opencode's own window). */
  forget(id: string): void {
    this.cards.delete(id);
  }
}
