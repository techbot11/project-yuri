import { describe, it, expect } from 'vitest'
import { speakerIsFresh, ownerChoice, ownerUtteranceAt, voiceApprovalCheck, REFUSAL_SPEECH, type VoiceRefusal } from './voice-approval'

type In = Parameters<typeof voiceApprovalCheck>[0]
const good: In = {
  decision: 'approve', voiceApprovals: true, ownerId: 'p1', speakerAvailable: true, continuous: false, speakerFresh: true,
  currentPerson: { id: 'p1', isNew: false }, pending: { id: 'aw-1', canAnswer: true },
}

describe('voiceApprovalCheck', () => {
  const rows: Array<[string, Partial<In>, VoiceRefusal]> = [
    ['disabled', { voiceApprovals: false }, 'disabled'],
    ['no owner', { ownerId: null }, 'no_owner'],
    ['speaker id unavailable', { speakerAvailable: false }, 'speaker_unavailable'],
    ['continuous gate', { continuous: true }, 'continuous_mode'],
    ['stale or unmatched last utterance', { speakerFresh: false }, 'unknown_speaker'],
    ['no current person', { currentPerson: undefined }, 'unknown_speaker'],
    ['new person', { currentPerson: { id: 'p1', isNew: true } }, 'unknown_speaker'],
    ['someone else', { currentPerson: { id: 'p2', isNew: false } }, 'not_owner'],
    ['nothing pending', { pending: null }, 'nothing_pending'],
    ['pending cannot be answered', { pending: { id: 'aw-1', canAnswer: false } }, 'cannot_answer'],
    ['always, even for the owner', { decision: 'always' }, 'always_by_voice'],
  ]
  for (const [name, over, reason] of rows) {
    it(`refuses: ${name}`, () => {
      expect(voiceApprovalCheck({ ...good, ...over })).toEqual({ ok: false, reason })
    })
  }
  it('approve -> once', () => {
    expect(voiceApprovalCheck(good)).toEqual({ ok: true, id: 'aw-1', reply: 'once' })
  })
  it('deny -> reject', () => {
    expect(voiceApprovalCheck({ ...good, decision: 'deny' })).toEqual({ ok: true, id: 'aw-1', reply: 'reject' })
  })
  it('has speech for every refusal, with the two verbatim lines', () => {
    for (const [, , r] of rows) expect(REFUSAL_SPEECH[r].length).toBeGreaterThan(0)
    expect(REFUSAL_SPEECH.not_owner).toBe("I'm not sure that's you — tap Approve in the notch.")
    expect(REFUSAL_SPEECH.always_by_voice).toBe("I can't grant that permanently by voice — tap Always in the notch.")
  })
})

import { answerApproval, type VoiceApprovalDeps } from './voice-approval'
describe('answerApproval', () => {
  const mk = (over: Partial<VoiceApprovalDeps> = {}, replies: Array<[string, string]> = []): VoiceApprovalDeps => ({
    voiceApprovals: () => true, ownerId: () => 'p1', speakerAvailable: () => true, continuous: () => false, speakerFresh: () => true,
    currentPerson: () => ({ id: 'p1', isNew: false }), newestPending: () => ({ id: 'aw-1', canAnswer: true }),
    reply: (id, r) => { replies.push([id, r]); return true }, ...over,
  })
  it('replies once / reject to the newest aw- request', () => {
    const r: Array<[string, string]> = []
    expect(answerApproval(mk({}, r), 'approve')).toBe('Approved.')
    expect(answerApproval(mk({}, r), 'deny')).toBe('Denied.')
    expect(r).toEqual([['aw-1', 'once'], ['aw-1', 'reject']])
  })
  it('never replies for always or a non-owner', () => {
    const r: Array<[string, string]> = []
    expect(answerApproval(mk({}, r), 'always')).toContain('Always')
    expect(answerApproval(mk({ currentPerson: () => ({ id: 'x', isNew: false }) }, r), 'approve')).toContain('not sure')
    expect(r).toEqual([])
  })
  it('ignores a pending item that is not an aw- request', () => {
    const r: Array<[string, string]> = []
    expect(answerApproval(mk({ newestPending: () => ({ id: 'yuri-1', canAnswer: true }) }, r), 'approve')).toContain('nothing waiting')
    expect(r).toEqual([])
  })
  it('says already answered when reply returns false', () => {
    expect(answerApproval(mk({ reply: () => false }), 'approve')).toBe('That one was already answered.')
  })
})

describe('speakerIsFresh', () => {
  it('fresh / stale / null / mismatch', () => {
    expect(speakerIsFresh({ personId: 'p1', at: 1000 }, 'p1', 21_000)).toBe(true)
    expect(speakerIsFresh({ personId: 'p1', at: 1000 }, 'p1', 21_001)).toBe(false)
    expect(speakerIsFresh({ personId: null, at: 1000 }, 'p1', 1001)).toBe(false)
    expect(speakerIsFresh({ personId: 'p2', at: 1000 }, 'p1', 1001)).toBe(false)
    expect(speakerIsFresh(undefined, 'p1', 1001)).toBe(false)
    expect(speakerIsFresh({ personId: 'p1', at: 1000 }, undefined, 1001)).toBe(false)
  })
})

describe('ownerChoice', () => {
  const people: Record<string, { displayName: string | null }> = { a: { displayName: 'Ankur' }, b: { displayName: null }, c: { displayName: '  ' } }
  const get = (id: string) => people[id] ?? null
  it('accepts named people and null only', () => {
    expect(ownerChoice('a', get)).toEqual({ set: 'a' })
    expect(ownerChoice(null, get)).toEqual({ set: null })
    expect(ownerChoice('b', get)).toBeNull()
    expect(ownerChoice('c', get)).toBeNull()
    expect(ownerChoice('zzz', get)).toBeNull()
    expect(ownerChoice(5, get)).toBeNull()
  })
})

describe('ownerUtteranceAt (C1: the server input)', () => {
  it("is the time of the latest utterance only when it was matched to the owner", () => {
    expect(ownerUtteranceAt({ personId: 'me', at: 1234 }, 'me')).toBe(1234)
    expect(ownerUtteranceAt({ personId: 'other', at: 1234 }, 'me')).toBeNull()
    expect(ownerUtteranceAt({ personId: null, at: 1234 }, 'me')).toBeNull()
    expect(ownerUtteranceAt(undefined, 'me')).toBeNull()
    expect(ownerUtteranceAt({ personId: 'me', at: 1234 }, null)).toBeNull()
  })
})

import { specialistCards, SAY_AFTER_CARD } from './voice-approval'

describe("a card from one of Yuri's specialists", () => {
  const replies: Array<[string, string]> = []
  const base = (over: Partial<VoiceApprovalDeps> = {}): VoiceApprovalDeps => ({
    voiceApprovals: () => true, ownerId: () => 'me', speakerAvailable: () => true, continuous: () => false,
    speakerFresh: () => true, currentPerson: () => ({ id: 'me', isNew: false }), newestPending: () => null,
    reply: () => { throw new Error('an own card must never be sent to the agent-watch engine') },
    ownCards: () => [{ id: 'per_1', askedAt: 1000, who: 'the Backend reviewer' }],
    ownerUtteranceAt: () => 2000,
    replyOwn: (id, r) => { replies.push([id, r]); return true },
    ...over,
  })
  const none = () => { replies.length = 0 }

  it('is approved once by the owner speaking after the card came up', () => {
    none()
    expect(answerApproval(base(), 'approve')).toBe('Approved for the Backend reviewer.')
    expect(answerApproval(base(), 'deny')).toBe('Denied for the Backend reviewer.')
    expect(replies).toEqual([['per_1', 'once'], ['per_1', 'reject']])
  })
  it('is never answered for a voice that is not the owner\'s, or one not matched just now', () => {
    none()
    expect(answerApproval(base({ currentPerson: () => ({ id: 'guest', isNew: false }) }), 'approve')).toBe("I'm not sure that's you. Choose Allow on the card.")
    expect(answerApproval(base({ currentPerson: () => ({ id: 'me', isNew: true }) }), 'approve')).toBe("I don't recognise your voice well enough. Choose Allow on the card.")
    expect(answerApproval(base({ speakerFresh: () => false }), 'approve')).toBe("I don't recognise your voice well enough. Choose Allow on the card.")
    expect(answerApproval(base({ currentPerson: () => undefined }), 'approve')).toContain('Choose Allow on the card.')
    expect(answerApproval(base({ ownerId: () => null }), 'approve')).toContain("which voice is yours")
    expect(answerApproval(base({ speakerAvailable: () => false }), 'approve')).toContain("can't recognise voices")
    expect(answerApproval(base({ continuous: () => true }), 'approve')).toContain('continuous mode')
    expect(answerApproval(base({ voiceApprovals: () => false }), 'approve')).toContain('turned off')
    expect(replies).toEqual([])
  })
  it('is not answered by what the owner said before the card came up (the request itself is not a yes)', () => {
    none()
    expect(answerApproval(base({ ownerUtteranceAt: () => 1000 }), 'approve')).toBe(SAY_AFTER_CARD)
    expect(answerApproval(base({ ownerUtteranceAt: () => 999 }), 'approve')).toBe(SAY_AFTER_CARD)
    expect(answerApproval(base({ ownerUtteranceAt: () => null }), 'approve')).toBe(SAY_AFTER_CARD)
    expect(answerApproval(base({ ownerUtteranceAt: undefined }), 'approve')).toBe(SAY_AFTER_CARD)
    expect(replies).toEqual([])
  })
  it('never grants always by voice', () => {
    none()
    expect(answerApproval(base(), 'always')).toBe("I can't allow that permanently by voice. Choose Always on the card.")
    expect(replies).toEqual([])
  })
  it('answers the newest one and says how many still wait', () => {
    none()
    const cards = [
      { id: 'per_1', askedAt: 1000, who: 'the Backend reviewer' },
      { id: 'per_3', askedAt: 1500, who: 'the l5-engineer' },
      { id: 'per_2', askedAt: 1200, who: 'the Backend reviewer' },
    ]
    expect(answerApproval(base({ ownCards: () => cards }), 'approve')).toBe('Approved for the l5-engineer. 2 more are waiting.')
    expect(answerApproval(base({ ownCards: () => cards.slice(0, 2) }), 'approve')).toBe('Approved for the l5-engineer. 1 more is waiting.')
    expect(replies).toEqual([['per_3', 'once'], ['per_3', 'once']])
  })
  it('says so when the card was answered meanwhile', () => {
    expect(answerApproval(base({ replyOwn: () => false }), 'approve')).toBe('That one was already answered.')
    expect(answerApproval(base({ replyOwn: undefined }), 'approve')).toBe('That one was already answered.')
  })
  it('gives way to a newer request from the user\'s own terminal agent, and wins over an older one', () => {
    none()
    const aw: Array<[string, string]> = []
    const withAw = (askedAt: number) => base({
      newestPending: () => ({ id: 'aw-9', canAnswer: true, askedAt }),
      reply: (id, r) => { aw.push([id, r]); return true },
    })
    expect(answerApproval(withAw(1800), 'approve')).toBe('Approved.')
    expect(answerApproval(withAw(500), 'approve')).toBe('Approved for the Backend reviewer.')
    expect(aw).toEqual([['aw-9', 'once']])
    expect(replies).toEqual([['per_1', 'once']])
  })
})

describe("a card from the rest of Yuri's own team", () => {
  it('is not answered by voice, and she says so instead of "nothing is waiting"', () => {
    const base = {
      voiceApprovals: () => true, ownerId: () => 'me', speakerAvailable: () => true, continuous: () => false,
      speakerFresh: () => true, currentPerson: () => ({ id: 'me', isNew: false }), newestPending: () => null, reply: () => true,
    }
    expect(answerApproval({ ...base, ownPending: () => true }, 'approve')).toBe("That one needs your click, so I can't answer it by voice. Choose Allow on the card.")
    expect(answerApproval({ ...base, ownPending: () => false }, 'approve')).toBe("There's nothing waiting for approval.")
    expect(answerApproval(base, 'approve')).toBe("There's nothing waiting for approval.")
    expect(answerApproval({ ...base, ownPending: () => true, ownCards: () => [] }, 'approve')).toContain('needs your click')
  })
})

describe('specialistCards', () => {
  const jobs = [
    { sessionId: 'ses_a', specialistId: 'sp1' },
    { sessionId: 'ses_b' },
    { sessionId: 'ses_c', specialistId: 'gone' },
    { specialistId: 'sp1' },
  ]
  const name = (id: string) => (id === 'sp1' ? 'Backend reviewer' : undefined)
  it("keeps only cards whose session is a specialist's run, named for the spoken answer", () => {
    const cards = [
      { id: 'per_1', sessionId: 'ses_a', askedAt: 10 },
      { id: 'per_2', sessionId: 'ses_b', askedAt: 20 },
      { id: 'per_3', sessionId: 'ses_c', askedAt: 30 },
      { id: 'per_4', sessionId: 'ses_unknown', askedAt: 40 },
      { id: 'per_5', sessionId: '', askedAt: 50 },
    ]
    expect(specialistCards(cards, jobs, name)).toEqual([{ id: 'per_1', askedAt: 10, who: 'the Backend reviewer' }])
  })
})
