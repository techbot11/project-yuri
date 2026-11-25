import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as staging from './stage-daemon-deps.mjs'

const { PLUGIN_FILES, shouldDrop, stagePlugin } = staging

/**
 * These rules decide what lands in the DMG. Two of them have already shipped a
 * broken build once, so they are pinned here.
 */
describe('shouldDrop', () => {
  it('keeps the ancestors of the host platform binary', () => {
    // cpSync filters DIRECTORIES too, so dropping an ancestor prunes the whole
    // subtree. An earlier regex matched `bin/napi-v3/darwin` and silently
    // shipped an onnxruntime with no binaries at all.
    for (const dir of ['/bin', '/bin/napi-v3', `/bin/napi-v3/${process.platform}`]) {
      expect(shouldDrop(dir), dir).toBe(false)
    }
    expect(shouldDrop(`/bin/napi-v3/${process.platform}/${process.arch}/onnxruntime_binding.node`))
      .toBe(false)
  })

  it('drops binaries for other platforms and architectures', () => {
    const otherPlatform = process.platform === 'win32' ? 'linux' : 'win32'
    const otherArch = process.arch === 'x64' ? 'arm64' : 'x64'
    expect(shouldDrop(`/bin/napi-v3/${otherPlatform}/x64/x.node`)).toBe(true)
    expect(shouldDrop(`/bin/napi-v3/${process.platform}/${otherArch}/x.node`)).toBe(true)
  })

  it('drops source maps', () => {
    expect(shouldDrop('/dist/index.js.map')).toBe(true)
  })

  it('drops build inputs and any model cache that leaked into node_modules', () => {
    // A .cache here would put a model inside the read-only bundle, which is the
    // bug the whole ~/.yuri/models change exists to fix.
    expect(shouldDrop('/.cache/speaker/model.onnx')).toBe(true)
    expect(shouldDrop('/deps/sqlite3.c')).toBe(true)
    expect(shouldDrop('/prebuilds/darwin-arm64/x.node')).toBe(true)
  })

  it('keeps ordinary library code', () => {
    for (const keep of ['/lib/index.js', '/package.json', '/build/Release/better_sqlite3.node']) {
      expect(shouldDrop(keep), keep).toBe(false)
    }
  })

  it('keeps node-pty prebuilt binaries and spawn-helper', () => {
    const host = `${process.platform}-${process.arch}`
    expect(shouldDrop('/prebuilds', 'node-pty')).toBe(false)
    expect(shouldDrop(`/prebuilds/${host}`, 'node-pty')).toBe(false)
    expect(shouldDrop(`/prebuilds/${host}/pty.node`, 'node-pty')).toBe(false)
    expect(shouldDrop(`/prebuilds/${host}/spawn-helper`, 'node-pty')).toBe(false)
    expect(shouldDrop('/prebuilds/win32-x64/pty.node', 'node-pty')).toBe(true)
    expect(shouldDrop('/prebuilds/darwin-arm64/pty.node', 'other-package')).toBe(true)
  })

  it('stages node-pty prebuilds with an executable spawn-helper', () => {
    expect(staging.stageRuntimePackage).toBeTypeOf('function')

    const root = mkdtempSync(join(tmpdir(), 'stage-node-pty-'))
    const src = join(root, 'src')
    const dest = join(root, 'dest')
    const hostDir = join(src, 'prebuilds', `${process.platform}-${process.arch}`)
    mkdirSync(hostDir, { recursive: true })
    writeFileSync(join(hostDir, 'pty.node'), 'native')
    writeFileSync(join(hostDir, 'spawn-helper'), 'helper')
    chmodSync(join(hostDir, 'spawn-helper'), 0o644)

    staging.stageRuntimePackage('node-pty', src, dest)

    expect(readFileSync(join(dest, 'prebuilds', `${process.platform}-${process.arch}`, 'pty.node'), 'utf8')).toBe('native')
    expect(statSync(join(dest, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')).mode & 0o777).toBe(0o755)
    rmSync(root, { recursive: true, force: true })
  })
})

describe('stagePlugin', () => {
  let root
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'stage-plugin-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('copies the bundle and its manifest into a fresh directory', () => {
    const src = join(root, 'dist')
    mkdirSync(src)
    for (const f of PLUGIN_FILES) writeFileSync(join(src, f), f)
    writeFileSync(join(src, 'stray.map'), 'x')
    const dest = join(root, 'out', 'opencode-plugin')
    mkdirSync(dest, { recursive: true })
    writeFileSync(join(dest, 'old.js'), 'stale')
    stagePlugin(src, dest)
    expect(readdirSync(dest).sort()).toEqual(['index.js', 'package.json'])
    expect(readFileSync(join(dest, 'index.js'), 'utf8')).toBe('index.js')
  })

  it('fails the package run when the plugin is not built', () => {
    const src = join(root, 'dist')
    mkdirSync(src)
    writeFileSync(join(src, 'index.js'), 'x')
    expect(() => stagePlugin(src, join(root, 'out'))).toThrow(/opencode plugin is not built \(package.json missing/)
  })
})
