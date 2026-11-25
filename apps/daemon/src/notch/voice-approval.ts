// Voice approval of the user's OWN coding agent's request (an `aw-` request from the notch's agent watch, or an
// `ide-` tool approval from Yuri IDE): the pure policy.
// Only the owner's voice may answer, and never "always" — a permanent grant needs a tap.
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

export interface VoiceApprovalDeps {
  voiceApprovals(): boolean
  ownerId(): string | null
  speakerAvailable(): boolean
  continuous(): boolean
  speakerFresh(): boolean
  currentPerson(): { id: string; isNew: boolean } | undefined
  /** Newest pending APPROVAL of the user's own agents (`aw-` notch request or `ide-` IDE tool card); never Yuri's own. */
  newestPending(): { id: string; canAnswer: boolean } | null
  reply(id: string, reply: 'once' | 'reject'): boolean
}

/** What Yuri says aloud. Runs inside the Live session: no model call. */
export function answerApproval(deps: VoiceApprovalDeps, decision: string): string {
  if (decision !== 'approve' && decision !== 'deny' && decision !== 'always') {
    return 'Say whether to approve or deny.'
  }
  const pending = deps.newestPending()
  const r = voiceApprovalCheck({
    decision,
    voiceApprovals: deps.voiceApprovals(),
    ownerId: deps.ownerId(),
    speakerAvailable: deps.speakerAvailable(),
    continuous: deps.continuous(),
    speakerFresh: deps.speakerFresh(),
    currentPerson: deps.currentPerson(),
    pending: pending && (pending.id.startsWith('aw-') || pending.id.startsWith('ide-')) ? pending : null,
  })
  if (!r.ok) return REFUSAL_SPEECH[r.reason]
  if (!deps.reply(r.id, r.reply)) return 'That one was already answered.'
  return r.reply === 'once' ? 'Approved.' : 'Denied.'
}
