#!/usr/bin/env node
/**
 * Stages the daemon's runtime dependencies for packaging.
 *
 * The daemon ships as ONE esbuild bundle (apps/daemon/dist/index.cjs) with the
 * modules it cannot bundle marked external — see the `--external:` flags in the
 * daemon's build script. Those still have to exist on disk beside the bundle at
 * runtime, and they did not: extraResources copied only `dist` and
 * `package.json`, so the packaged daemon died on `require('better-sqlite3')`.
 *
 * It looked fine in testing purely because the built .app sat inside the repo,
 * where Node's resolver walks up and finds the workspace's node_modules. From
 * /Applications there is no such ancestor.
 *
 * Two things make this more than a copy:
 *
 *   ABI. The daemon runs under ELECTRON_RUN_AS_NODE (see src/main/index.ts), so
 *   native modules must match ELECTRON's Node ABI (133 on Electron 35), not the
 *   system Node the workspace installed for (137 on Node 24). better-sqlite3 is
 *   node-gyp built, so its *electron* prebuild is fetched rather than compiled.
 *   onnxruntime-node needs nothing: its binaries are napi-v3, and N-API is ABI
 *   stable across runtimes.
 *
 *   Size. onnxruntime-node ships binaries for six platforms; only the host's is
 *   kept. (Until 2026-11-17 speaker ID ran on transformers.js, which with sharp
 *   and onnxruntime-web made this set ~62 MB pruned; ResNet34 needs neither.)
 *
 * The MODEL is not shipped at all. The 26 MB WeSpeaker ResNet34 is downloaded once
 * into ~/.yuri/models/speaker (MODEL_CACHE_DIR in the daemon), pinned by sha256 —
 * never inside node_modules, which is read-only in an installed .app.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const appDir = resolve(here, '..')
const workspaceRoot = resolve(appDir, '..', '..')
const outDir = join(appDir, 'resources', 'daemon-deps')
const stageDir = join(outDir, 'node_modules')

/**
 * What the daemon needs at runtime but does not bundle (the daemon build's
 * `--external:` flags). Everything these depend on is discovered from their
 * manifests — hand-listing transitive deps turned into whack-a-mole.
 */
const ROOTS = ['better-sqlite3', 'onnxruntime-node', 'node-pty', '@anthropic-ai/claude-agent-sdk']

/** Needs an Electron-ABI rebuild (node-gyp, not N-API). */
const NATIVE = new Set(['better-sqlite3'])

/**
 * Reachable from ROOTS but not needed at runtime. Excluded from the walk, so
 * their own subtrees drop out too.
 *
 *   prebuild-install  better-sqlite3's INSTALL-time helper (it is a normal
 *                     dependency, not a dev one) and it drags in tar, rc,
 *                     node-abi, simple-get…
 *   @types/node       type declarations.
 */
const EXCLUDE = new Set(['prebuild-install', '@types/node'])

const electronVersion = require('electron/package.json').version

/**
 * Where a package lives, or null.
 *
 * Checks disk rather than require.resolve('<pkg>/package.json'): a package whose
 * `exports` map hides "./package.json" throws ERR_PACKAGE_PATH_NOT_EXPORTED even
 * though it is right there (that once silently skipped the whole ML stack). Both
 * roots are searched because onnxruntime-node is a dependency of
 * @yuri/voice-engine, so the hoisted linker puts it in the workspace root.
 */
function packageDir(name) {
  for (const from of [appDir, workspaceRoot]) {
    const dir = join(from, 'node_modules', name)
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  return null
}

/**
 * Every package reachable from ROOTS. optionalDependencies are included on
 * purpose: that is how packages declare their per-platform native halves. Only
 * what the installer actually put on disk is staged, which is naturally the
 * host's platform set.
 */
function collect(roots) {
  const found = new Map()
  const missing = []
  const queue = [...roots]
  while (queue.length) {
    const name = queue.shift()
    if (found.has(name) || EXCLUDE.has(name)) continue
    const dir = packageDir(name)
    if (!dir) { missing.push(name); continue }
    found.set(name, dir)
    let manifest
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    } catch { continue }
    for (const dep of [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}),
    ]) queue.push(dep)
  }
  return { found, missing }
}

/**
 * Whether a path inside a staged package should be dropped.
 *
 * `rel` is relative to the package root, with a leading slash. cpSync calls this
 * for DIRECTORIES as well as files, and returning false prunes the whole subtree
 * — so every rule must keep the ancestors of anything it wants to keep. Getting
 * that wrong silently shipped an onnxruntime with no binaries at all.
 */
export function shouldDrop(rel, pkg) {
  // node-pty's N-API binaries live in prebuilds/<platform>-<arch>/ (pty.node + spawn-helper); they ARE
  // the runtime, so keep the host's and drop the rest. Checked before the generic rule below drops them.
  if (pkg === 'node-pty') {
    const p = rel.match(/^\/prebuilds(?:\/([^/]+))?/)
    if (p) return p[1] !== undefined && p[1] !== `${process.platform}-${process.arch}`
  }
  // Build inputs, and any model cache that leaked into node_modules.
  if (/(^|\/)(deps|\.github|prebuilds|\.cache|test|tests|docs)(\/|$)/.test(rel)) return true
  // Source maps, never read at runtime.
  if (rel.endsWith('.map')) return true

  // onnxruntime-node ships binaries for six platforms; keep only the host's.
  // Compared segment by segment so `bin`, `bin/napi-v3` and `bin/napi-v3/darwin`
  // all survive as ancestors of the one directory that is kept.
  const m = rel.match(/^\/bin\/napi-v[0-9]+\/([^/]+)(?:\/([^/]+))?/)
  if (m) {
    if (m[1] !== process.platform) return true
    if (m[2] && m[2] !== process.arch) return true
  }
  return false
}

/**
 * The `yuri` opencode plugin, as the daemon's brain loads it: a DIRECTORY holding the bundle as
 * `index.js` plus its package.json (opencode 2.1.2 takes only a directory and resolves
 * `<dir>/index` in it). Shipped as Resources/daemon/opencode-plugin, beside the daemon's dist,
 * where `resolvePluginPath` looks first.
 */
/**
 * Copy one runtime package into the staging dir, pruned by shouldDrop. node-pty's spawn-helper is
 * installed without its execute bit, and macOS PTY spawns fail ("posix_spawnp failed") without it.
 */
export function stageRuntimePackage(name, src, dest) {
  mkdirSync(dirname(dest), { recursive: true })   // scoped names have a directory level
  cpSync(src, dest, {
    recursive: true, dereference: true,
    filter: (p) => !shouldDrop(p.slice(src.length), name),
  })
  if (name === 'node-pty') {
    const helper = join(dest, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')
    if (existsSync(helper)) chmodSync(helper, 0o755)
  }
}

export const PLUGIN_FILES = ['index.js', 'package.json']

/** Copies the built plugin into `dest`; throws, naming the build, when it is not built. */
export function stagePlugin(src, dest) {
  const absent = PLUGIN_FILES.filter((f) => !existsSync(join(src, f)))
  if (absent.length) {
    throw new Error(`[stage] the opencode plugin is not built (${absent.join(', ')} missing in ${src}); run \`pnpm --filter @yuri/opencode-plugin build\``)
  }
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  for (const f of PLUGIN_FILES) copyFileSync(join(src, f), join(dest, f))
}

// Importable for tests; only the CLI path stages anything.
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  console.log(`[stage] electron ${electronVersion} · ${process.platform}-${process.arch}`)

  const { found, missing } = collect(ROOTS)
  for (const name of ROOTS) {
    if (missing.includes(name)) throw new Error(`[stage] required module not installed: ${name}`)
  }
  if (missing.length) console.log(`[stage] not installed, skipped: ${missing.join(', ')}`)

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(stageDir, { recursive: true })

  for (const [name, src] of found) stageRuntimePackage(name, src, join(stageDir, name))
  console.log(`[stage] staged ${found.size} packages`)

  // Replace the system-ABI binary with Electron's. prebuild-install writes into
  // build/Release, so the stale copy is dropped first.
  for (const name of NATIVE) {
    const dest = join(stageDir, name)
    rmSync(join(dest, 'build'), { recursive: true, force: true })
    execFileSync(
      process.execPath,
      [
        require.resolve('prebuild-install/bin.js', { paths: [appDir, workspaceRoot] }),
        '--runtime', 'electron',
        '--target', electronVersion,
        '--arch', process.arch,
        '--platform', process.platform,
      ],
      { cwd: dest, stdio: ['ignore', 'ignore', 'inherit'] },
    )
    const binary = join(dest, 'build', 'Release', `${name.replace(/-/g, '_')}.node`)
    if (!existsSync(binary)) throw new Error(`[stage] no Electron build produced for ${name}`)
    console.log(`[stage] ${name}: electron ${electronVersion} prebuild in place`)
  }

  stagePlugin(join(workspaceRoot, 'packages', 'opencode-plugin', 'dist'), join(outDir, 'opencode-plugin'))
  console.log('[stage] opencode plugin staged')

  console.log('[stage] done')
}
