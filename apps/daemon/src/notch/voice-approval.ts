// Voice approval of a request from the user's OWN coding agent (an `aw-` request) or from one of Yuri's
// specialists: the pure policy. Only the owner's voice may answer, and never "always" — a permanent grant needs a tap.
export type VoiceRefusal =
  | 'disabled' | 'no_owner' | 'speaker_unavailable' | 'continuous_mode' | 'unknown_speaker'
  | 'not_owner' | 'nothing_pending' | 'cannot_answer' | 'always_by_voice'

export function voiceApprovalCheck(i: {
  decision: 'approve' | 'deny' | 'always'
  voiceApprovals: boolean
  ownerId: string | null
  speakerAvailable: boolean
  continuous: boolean
  /** The most recent utterance was positively identified as currentPerson, recently (see speakerIsFresh). */
  speakerFresh: boolean
  currentPerson: { id: string; isNew: boolean } | undefined
  pending: { id: string; canAnswer: boolean } | null
}): { ok: true; id: string; reply: 'once' | 'reject' } | { ok: false; reason: VoiceRefusal } {
  const no = (reason: VoiceRefusal) => ({ ok: false as const, reason })
  if (!i.voiceApprovals) return no('disabled')
  if (!i.ownerId) return no('no_owner')
  if (!i.speakerAvailable) return no('speaker_unavailable')
  if (i.continuous) return no('continuous_mode')
  if (!i.currentPerson || i.currentPerson.isNew || !i.speakerFresh) return no('unknown_speaker')
  if (i.currentPerson.id !== i.ownerId) return no('not_owner')
  if (!i.pending) return no('nothing_pending')
  if (!i.pending.canAnswer) return no('cannot_answer')
  if (i.decision === 'always') return no('always_by_voice')
  return { ok: true, id: i.pending.id, reply: i.decision === 'approve' ? 'once' : 'reject' }
}

export const SPEAKER_FRESH_MS = 20_000

/** True only when the latest utterance was matched to the current person within the window. */
export function speakerIsFresh(
  last: { personId: string | null; at: number } | undefined,
  currentPersonId: string | undefined,
  now: number,
): boolean {
  return !!last && last.personId !== null && last.personId === currentPersonId && now - last.at <= SPEAKER_FRESH_MS
}

/** When the owner last spoke, by voiceprint: the latest utterance's time if it matched the owner, else null. */
export function ownerUtteranceAt(
  last: { personId: string | null; at: number } | undefined,
  ownerId: string | null,
): number | null {
  return last && ownerId && last.personId === ownerId ? last.at : null
}

/** voice_owner_set accepts only a named person; anything else leaves the owner unchanged. */
export function ownerChoice(
  personId: unknown,
  get: (id: string) => { displayName: string | null } | null,
): { set: string | null } | null {
  if (personId === null) return { set: null }
  if (typeof personId !== 'string') return null
  const p = get(personId)
  return p && p.displayName && p.displayName.trim() !== '' ? { set: personId } : null
}

export const REFUSAL_SPEECH: Record<VoiceRefusal, string> = {
  disabled: 'Voice approvals are turned off — tap Approve in the notch.',
  no_owner: "I don't know which voice is yours yet — pick it in the notch settings, or tap Approve in the notch.",
  speaker_unavailable: "I can't recognise voices right now — tap Approve in the notch.",
  continuous_mode: "I can't check who's speaking in continuous mode — tap Approve in the notch.",
  unknown_speaker: "I don't recognise your voice well enough — tap Approve in the notch.",
  not_owner: "I'm not sure that's you — tap Approve in the notch.",
  nothing_pending: "There's nothing waiting for approval.",
  cannot_answer: "That one can't be answered from here — answer it in the terminal.",
  always_by_voice: "I can't grant that permanently by voice — tap Always in the notch.",
}

/** The same refusals for a card of one of Yuri's specialists: it sits on a card, not in the notch. */
export const OWN_REFUSAL_SPEECH: Record<VoiceRefusal, string> = {
  disabled: 'Voice approvals are turned off. Choose Allow on the card.',
  no_owner: "I don't know which voice is yours yet. Pick it in the notch settings, or choose Allow on the card.",
  speaker_unavailable: "I can't recognise voices right now. Choose Allow on the card.",
  continuous_mode: "I can't check who's speaking in continuous mode. Choose Allow on the card.",
  unknown_speaker: "I don't recognise your voice well enough. Choose Allow on the card.",
  not_owner: "I'm not sure that's you. Choose Allow on the card.",
  nothing_pending: "There's nothing waiting for approval.",
  cannot_answer: "That one can't be answered from here. Choose Allow on the card.",
  always_by_voice: "I can't allow that permanently by voice. Choose Always on the card.",
}

export const OWN_TEAM = "That one needs your click, so I can't answer it by voice. Choose Allow on the card."

/** The owner's last matched utterance is not newer than the card: what started the work is never its yes. */
export const SAY_AFTER_CARD = 'Say approve or deny now that the card is up.'

/** A card raised by one of Yuri's specialists: the only kind of her own team's cards a voice may answer. */
export interface OwnCard { id: string; askedAt: number; who: string }

/**
 * The pending cards that belong to a specialist's run, named for the spoken answer. A card whose session is not
 * a run of a specialist that still exists is left out (her thinking, a plain job, a routine, a deleted specialist).
 */
export function specialistCards(
  cards: Array<{ id: string; sessionId: string; askedAt: number }>,
  jobs: Array<{ sessionId?: string; specialistId?: string }>,
  name: (specialistId: string) => string | undefined,
): OwnCard[] {
  const out: OwnCard[] = []
  for (const c of cards) {
    if (!c.sessionId) continue
    const id = jobs.find((j) => j.sessionId === c.sessionId)?.specialistId
    const n = id ? name(id) : undefined
    if (n) out.push({ id: c.id, askedAt: c.askedAt, who: `the ${n}` })
  }
  return out
}

export interface VoiceApprovalDeps {
  voiceApprovals(): boolean
  ownerId(): string | null
  speakerAvailable(): boolean
  continuous(): boolean
  speakerFresh(): boolean
  currentPerson(): { id: string; isNew: boolean } | undefined
  /** Newest pending APPROVAL of the user's own agent (an `aw-` request); never Yuri's own. */
  newestPending(): { id: string; canAnswer: boolean; askedAt?: number } | null
  reply(id: string, reply: 'once' | 'reject'): boolean
  /** Cards of her own team that need a click (her thinking, a plain job, a connector write, a rights change). */
  ownPending?(): boolean
  /** Pending cards from her specialists' runs (specialistCards). */
  ownCards?(): OwnCard[]
  /** Answers one of ownCards; false when it is no longer waiting. */
  replyOwn?(id: string, reply: 'once' | 'reject'): boolean
  /** When the owner last spoke, by voiceprint (ownerUtteranceAt). */
  ownerUtteranceAt?(): number | null
}

/** What Yuri says aloud. Runs inside the Live session: no model call. */
export function answerApproval(deps: VoiceApprovalDeps, decision: string): string {
  if (decision !== 'approve' && decision !== 'deny' && decision !== 'always') {
    return 'Say whether to approve or deny.'
  }
  const newest = deps.newestPending()
  const pending = newest && newest.id.startsWith('aw-') ? newest : null
  const asked: 'approve' | 'deny' | 'always' = decision
  const owner = {
    decision: asked,
    voiceApprovals: deps.voiceApprovals(),
    ownerId: deps.ownerId(),
    speakerAvailable: deps.speakerAvailable(),
    continuous: deps.continuous(),
    speakerFresh: deps.speakerFresh(),
    currentPerson: deps.currentPerson(),
  }
  const cards = deps.ownCards?.() ?? []
  const own = cards.length ? cards.reduce((a, b) => (b.askedAt >= a.askedAt ? b : a)) : null
  // A specialist's card, unless the user's own terminal agent asked more recently. Yuri raised this request
  // herself, so the model's word that "the user said yes" is not enough: the owner's voiceprint must have matched
  // an utterance made AFTER the card appeared, and it is answered once, never remembered.
  if (own && !(pending && (pending.askedAt ?? 0) > own.askedAt)) {
    const r = voiceApprovalCheck({ ...owner, pending: { id: own.id, canAnswer: true } })
    if (!r.ok) return OWN_REFUSAL_SPEECH[r.reason]
    const spoke = deps.ownerUtteranceAt?.() ?? null
    if (spoke === null || spoke <= own.askedAt) return SAY_AFTER_CARD
    if (!deps.replyOwn?.(r.id, r.reply)) return 'That one was already answered.'
    const rest = cards.length - 1
    const more = rest === 0 ? '' : ` ${rest} more ${rest === 1 ? 'is' : 'are'} waiting.`
    return `${r.reply === 'once' ? 'Approved' : 'Denied'} for ${own.who}.${more}`
  }
  // The rest of her own team's cards: she is the one asking, so her hearing "approve" cannot be the answer. Said
  // plainly, or she reports "nothing is waiting" while a card sits on screen (and the user thinks it was approved).
  if (!pending && deps.ownPending?.()) return OWN_TEAM
  const r = voiceApprovalCheck({ ...owner, pending })
  if (!r.ok) return REFUSAL_SPEECH[r.reason]
  if (!deps.reply(r.id, r.reply)) return 'That one was already answered.'
  return r.reply === 'once' ? 'Approved.' : 'Denied.'
}
