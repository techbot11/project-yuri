import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, describe, expect, it } from 'vitest'
import { isTrashable, readTrashRoots } from './ide-trash'

const base = realpathSync(mkdtempSync(join(tmpdir(), 'ide-trash-main-')))
const home = join(base, 'home')
const proj = join(home, 'code', 'app')
const outside = join(base, 'elsewhere')
mkdirSync(join(proj, 'src'), { recursive: true })
mkdirSync(outside, { recursive: true })
writeFileSync(join(proj, 'src', 'a.ts'), 'x')
writeFileSync(join(outside, 'secret.txt'), 'x')
symlinkSync(outside, join(proj, 'linked'))
symlinkSync(join(outside, 'secret.txt'), join(proj, 'src', 'shortcut'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

describe('trash guard', () => {
  it('refuses the root, the home folder and what contains it', () => {
    for (const p of ['/', '/Users', home, `${home}/`, `${home}/../home`, 'relative/x', '', 42, '/tmp/x\0y']) expect(isTrashable(p, home, [proj])).toBe(false)
  })
  it('allows a path strictly inside a registered root', () => {
    expect(isTrashable(join(proj, 'src', 'a.ts'), home, [proj])).toBe(true)
    expect(isTrashable(join(proj, 'src'), home, [proj])).toBe(true)
  })
  it('refuses the root itself and anything outside every root', () => {
    expect(isTrashable(proj, home, [proj])).toBe(false)
    expect(isTrashable(join(outside, 'secret.txt'), home, [proj])).toBe(false)
    expect(isTrashable(join(proj, 'src', 'a.ts'), home, [])).toBe(false)
    expect(isTrashable(join(proj, 'src', 'a.ts'), home, [join(base, 'gone')])).toBe(false)
    // A root as wide as home (or above it) counts for nothing.
    expect(isTrashable(join(proj, 'src', 'a.ts'), home, [home])).toBe(false)
    expect(isTrashable(join(proj, 'src', 'a.ts'), home, ['/'])).toBe(false)
  })
  it('follows a symlinked parent out of the project, but lets a link itself be trashed', () => {
    expect(isTrashable(join(proj, 'linked', 'secret.txt'), home, [proj])).toBe(false)
    expect(isTrashable(join(proj, 'src', 'shortcut'), home, [proj])).toBe(true)
  })
  it('reads the daemon list, failing closed', () => {
    const f = join(base, 'roots.json')
    expect(readTrashRoots(f)).toEqual([])
    writeFileSync(f, '{nope'); expect(readTrashRoots(f)).toEqual([])
    writeFileSync(f, '{}'); expect(readTrashRoots(f)).toEqual([])
    writeFileSync(f, JSON.stringify({ roots: ['/a', 3, 'rel', '/b'] })); expect(readTrashRoots(f)).toEqual(['/a', '/b'])
  })
})
