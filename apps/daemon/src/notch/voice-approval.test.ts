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
  it('approves an ide- card for the owner, never always, never a non-owner', () => {
    const r: Array<[string, string]> = []
    const ide = { newestPending: () => ({ id: 'ide-abc', canAnswer: true }) }
    expect(answerApproval(mk(ide, r), 'approve')).toBe('Approved.')
    expect(answerApproval(mk(ide, r), 'always')).toContain('Always')
    expect(answerApproval(mk({ ...ide, currentPerson: () => ({ id: 'x', isNew: false }) }, r), 'approve')).toContain('not sure')
    expect(answerApproval(mk({ ...ide, speakerFresh: () => false }, r), 'approve')).toContain("don't recognise")
    expect(r).toEqual([['ide-abc', 'once']])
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
