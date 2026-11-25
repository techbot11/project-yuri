import { describe, expect, it } from 'vitest'
import { buildGraphRows, relativeShort } from './ide-graph'
import type { IdeGitCommit } from './ide-types'

const c = (hash: string, parents: string[]): IdeGitCommit => ({ hash, shortHash: hash, author: 'a', email: 'e', ts: 0, subject: hash, parents, refs: [] })

describe('graph rows', () => {
  it('linear history stays in lane 0', () => {
    const rows = buildGraphRows([c('c', ['b']), c('b', ['a']), c('a', [])])
    expect(rows.map((r) => [r.column, r.width])).toEqual([[0, 1], [0, 1], [0, 1]])
    expect(rows[0]!.outgoing).toEqual([{ from: 0, to: 0, color: 0 }])
    expect(rows[2]!.outgoing).toEqual([])
  })

  it('a merge opens a lane for the second parent and closes it where it joins', () => {
    // m merges side (s) into main (b); both come from a.
    const rows = buildGraphRows([c('m', ['b', 's']), c('s', ['a']), c('b', ['a']), c('a', [])])
    expect(rows[0]).toMatchObject({ column: 0, width: 2, outgoing: [{ from: 0, to: 0, color: 0 }, { from: 0, to: 1, color: 1 }] })
    expect(rows[1]).toMatchObject({ column: 1, through: [{ column: 0, color: 0 }] })
    // b's parent a is already awaited in lane 1: b's edge joins it there and lane 0 closes.
    expect(rows[2]).toMatchObject({ column: 0, outgoing: [{ from: 0, to: 1, color: 1 }] })
    expect(rows[3]).toMatchObject({ column: 1, incoming: [{ from: 1, to: 1, color: 1 }], through: [], outgoing: [] })
  })
})

describe('relativeShort', () => {
  it('formats seconds to years', () => {
    const now = 1_000_000_000_000
    expect(relativeShort(now - 20_000, now)).toBe('now')
    expect(relativeShort(now - 5 * 60_000, now)).toBe('5m')
    expect(relativeShort(now - 3 * 3_600_000, now)).toBe('3h')
    expect(relativeShort(now - 2 * 86_400_000, now)).toBe('2d')
    expect(relativeShort(now - 40 * 86_400_000, now)).toBe('1mo')
    expect(relativeShort(now - 800 * 86_400_000, now)).toBe('2y')
  })
})
