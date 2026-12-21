import { execFile } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

/**
 * The opencode Yuri's server runs: the user's INSTALLED opencode 2.x when there is one, else a
 * pinned build fetched into `~/.yuri/opencode/<version>/opencode`.
 *
 * The installed one comes first because her server shares the user's opencode database: the
 * build that migrates that database is then the build she runs, so it can never be newer than
 * her binary understands (a pinned build refused to start every time the user's opencode moved
 * the schema past it). The price is that `@opencode/client` is built for ONE version
 * (`OPENCODE_VERSION`) and the v2 API is labelled experimental; a minor-version difference is
 * said once in Activity by the brain, not refused.
 *
 * The pinned fallback is for a machine with no opencode 2.x. v2 is NOT on GitHub releases — the
 * official installer pulls the npm platform tarball, so we do the same and verify the tgz
 * against a pinned sha256 (the installer itself checks nothing). All I/O goes through
 * `BinaryDeps` so the decision logic is testable without a real download.
 */

/** The version `@opencode/client` is pinned to, and the build the fallback download fetches. */
export const OPENCODE_VERSION = '2.6.3';

export type OpencodeTarget = 'darwin-arm64' | 'darwin-x64';

export const OPENCODE_ARTIFACTS: Record<OpencodeTarget, { url: string; sha256: string; inner: string }> = {
  'darwin-arm64': {
    url: `https://registry.npmjs.org/@opencode/cli-darwin-arm64/-/cli-darwin-arm64-${OPENCODE_VERSION}.tgz`,
    sha256: 'a4867d2d03d310535049189e49497ebd62fae144c841636c903c64e925ec9ed5',
    inner: 'package/bin/opencode',
  },
  'darwin-x64': {
    url: `https://registry.npmjs.org/@opencode/cli-darwin-x64/-/cli-darwin-x64-${OPENCODE_VERSION}.tgz`,
    sha256: '1a06465d3191aeae9da2015da8311993a16ee99b96bb01ce3e709c2254b9d250',
    inner: 'package/bin/opencode',
  },
};

/** `missing`: the archive held no binary at `inner` (a repackaged tarball), not a wrong version. */
export type BinaryErrorCode = 'unsupported_platform' | 'checksum' | 'missing' | 'version';

export class BinaryError extends Error {
  constructor(
    public readonly code: BinaryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BinaryError';
  }
}

export interface BinaryDeps {
  platformKey: () => keyof typeof OPENCODE_ARTIFACTS | null;
  download: (url: string, dest: string) => Promise<void>;
  sha256: (file: string) => Promise<string>;
  /** Extracts `inner` from the archive and places it, executable, at `dest` (the final file path). */
  extract: (archive: string, inner: string, dest: string) => Promise<void>;
  exists: (p: string) => boolean;
  run: (bin: string, args: string[], timeoutMs?: number) => Promise<string>;
  /** Best-effort delete of a file or directory; missing is fine. */
  remove: (p: string) => void;
  /** The directories of the daemon's PATH, in order (already widened by installSystemPath). */
  pathDirs: () => string[];
}

/** Which opencode her server runs: the user's own, or the pinned build Yuri fetched. */
export interface BrainBinary {
  bin: string;
  /** What `--version` reported; her server's `/api/info` must report the same. */
  version: string;
  source: 'installed' | 'pinned';
}

export function brainBinaryPath(home: string, version: string = OPENCODE_VERSION): string {
  return path.join(home, '.yuri', 'opencode', version, 'opencode');
}

/**
 * `opencode v2.1.2` / `2.1.2` → `2.1.2`; anything without a semver → null. A pre-release or build
 * suffix stays on (`2.1.2-beta`), so it never passes for the pin it is not.
 */
export function parseOpencodeVersion(out: string): string | null {
  const m = /(?<![\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?![\w]|\.\w)/.exec(out);
  return m ? m[1] : null;
}

/** A cached binary answers at once; 15 s is plenty. */
const VERSION_TIMEOUT_MS = 15_000;
/**
 * macOS scans a newly downloaded executable on its first exec (~6 s even when idle; far longer while
 * the daemon starts its MCP servers and the window loads), so a fresh binary gets one longer try.
 */
const FIRST_RUN_TIMEOUT_MS = 90_000;

async function reportedVersion(
  bin: string,
  deps: BinaryDeps,
  timeoutMs = VERSION_TIMEOUT_MS,
): Promise<{ version: string | null; error?: string; output?: string }> {
  try {
    const output = await deps.run(bin, ['--version'], timeoutMs);
    return { version: parseOpencodeVersion(output), output };
  } catch (err) {
    const e = err as { code?: unknown; signal?: unknown; killed?: unknown; message?: unknown };
    const why = e.killed ? `timed out after ${Math.round(timeoutMs / 1000)} s` : (e.code ?? e.signal ?? e.message);
    return { version: null, error: String(why ?? 'unknown error') };
  }
}

/**
 * Where an installed opencode may be, in order: the official installer's `~/.opencode/bin`, then
 * the PATH. Yuri's own fetched builds (`~/.yuri/opencode/`) are never "installed".
 */
export function installedCandidates(home: string, pathDirs: readonly string[]): string[] {
  const own = path.join(home, '.yuri') + path.sep;
  const out: string[] = [];
  for (const dir of [path.join(home, '.opencode', 'bin'), ...pathDirs]) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const bin = path.join(dir, 'opencode');
    if (!bin.startsWith(own) && !out.includes(bin)) out.push(bin);
  }
  return out;
}

/** A release build of v2: her client speaks the v2 API only, and a pre-release is nobody's baseline. */
const isV2Release = (version: string | null): version is string => !!version && /^2\.\d+\.\d+$/.test(version);

/**
 * The user's installed opencode 2.x, or null. A candidate that is there but does not answer
 * gets one longer try (a busy start, or macOS scanning a just-updated binary); one that answers
 * with anything but a 2.x release (v1, a beta) is passed over.
 */
export async function findInstalledOpencode(home: string, deps: BinaryDeps): Promise<BrainBinary | null> {
  for (const bin of installedCandidates(home, deps.pathDirs())) {
    if (!deps.exists(bin)) continue;
    let said = await reportedVersion(bin, deps);
    if (said.error !== undefined) said = await reportedVersion(bin, deps, FIRST_RUN_TIMEOUT_MS);
    if (isV2Release(said.version)) return { bin, version: said.version, source: 'installed' };
  }
  return null;
}

/** The binary her server runs: the installed opencode 2.x, else the pinned build (fetched on first use). */
export async function resolveBrainBinary(
  home: string,
  deps: BinaryDeps,
  onState?: (s: 'downloading' | 'ready') => void,
): Promise<BrainBinary> {
  const installed = await findInstalledOpencode(home, deps);
  if (installed) {
    onState?.('ready');
    return installed;
  }
  return { bin: await ensureBrainBinary(home, deps, onState), version: OPENCODE_VERSION, source: 'pinned' };
}

/** Whether two versions differ in major or minor (patch releases are not worth a note). */
export function minorDiffers(a: string, b: string): boolean {
  const mm = (v: string) => v.split('.').slice(0, 2).join('.');
  return mm(a) !== mm(b);
}

export async function ensureBrainBinary(
  home: string,
  deps: BinaryDeps,
  onState?: (s: 'downloading' | 'ready') => void,
): Promise<string> {
  const target = deps.platformKey();
  if (!target) {
    throw new BinaryError(
      'unsupported_platform',
      `Yuri's own opencode is only available for macOS (arm64 / x64), not ${process.platform}/${process.arch}.`,
    );
  }
  const artifact = OPENCODE_ARTIFACTS[target];
  const bin = brainBinaryPath(home);

  // A binary that is there but reports another version (interrupted copy, manual
  // swap) is replaced rather than trusted.
  if (deps.exists(bin) && (await reportedVersion(bin, deps)).version === OPENCODE_VERSION) {
    onState?.('ready');
    return bin;
  }

  onState?.('downloading');
  const archive = path.join(path.dirname(bin), '.download');
  try {
    await deps.download(artifact.url, archive);
    const got = await deps.sha256(archive);
    if (got !== artifact.sha256) {
      throw new BinaryError('checksum', `opencode ${OPENCODE_VERSION} download failed its checksum check (got ${got}).`);
    }
    await deps.extract(archive, artifact.inner, bin);
  } finally {
    deps.remove(archive);
  }

  if (!deps.exists(bin)) {
    throw new BinaryError('missing', `opencode ${OPENCODE_VERSION} was not found after extraction.`);
  }
  let first = await reportedVersion(bin, deps);
  // Only a failed run is retried; a binary that answers (with the wrong version, or none) is wrong.
  if (first.error !== undefined) first = await reportedVersion(bin, deps, FIRST_RUN_TIMEOUT_MS);
  if (first.version !== OPENCODE_VERSION) {
    deps.remove(bin);
    const printed = (first.output ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
    const said = first.version
      ?? (first.error !== undefined ? `nothing (${first.error})` : printed ? `no version (it printed "${printed}")` : 'no version (it printed nothing)');
    throw new BinaryError('version', `Expected opencode ${OPENCODE_VERSION} but the binary reports ${said}.`);
  }
  onState?.('ready');
  return bin;
}

/** No response headers within `connectMs`, or no bytes for `stallMs`, or longer than `totalMs` → abort. */
export interface DownloadLimits {
  connectMs: number;
  stallMs: number;
  totalMs: number;
}

/** ~85 MB: generous for a slow link, but a stalled or hung fetch must fail, not hold the start forever. */
export const DOWNLOAD_LIMITS: DownloadLimits = { connectMs: 30_000, stallMs: 60_000, totalMs: 15 * 60_000 };

/**
 * Streams `url` to `dest`, failing (never hanging) on a slow connect, a stall, or an overall cap.
 * The brain's start is memoized and every think and job waits on it, so an unbounded fetch here
 * would leave them all waiting for the daemon's lifetime.
 */
export async function downloadTo(url: string, dest: string, limits: DownloadLimits = DOWNLOAD_LIMITS): Promise<void> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const ctrl = new AbortController();
  const fail = (why: string) => () => ctrl.abort(new Error(`Download of opencode ${OPENCODE_VERSION} ${why}.`));
  const total = setTimeout(fail(`took longer than ${Math.round(limits.totalMs / 60_000)} min`), limits.totalMs);
  let idle = setTimeout(fail(`got no response within ${Math.round(limits.connectMs / 1000)} s`), limits.connectMs);
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(fail(`stalled (no data for ${Math.round(limits.stallMs / 1000)} s)`), limits.stallMs);
  };
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status} for ${url}`);
    bump();
    const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    body.on('data', bump);
    await pipeline(body, fs.createWriteStream(dest), { signal: ctrl.signal });
  } catch (err) {
    // The abort reason says which limit tripped; the raw error is only "This operation was aborted".
    if (ctrl.signal.aborted && ctrl.signal.reason instanceof Error) throw ctrl.signal.reason;
    throw err;
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
  }
}

export function realBinaryDeps(): BinaryDeps {
  return {
    platformKey: () => {
      if (process.platform !== 'darwin') return null;
      if (process.arch === 'arm64') return 'darwin-arm64';
      if (process.arch === 'x64') return 'darwin-x64';
      return null;
    },
    download: (url, dest) => downloadTo(url, dest),
    sha256: async (file) => {
      const hash = createHash('sha256');
      await pipeline(fs.createReadStream(file), hash);
      return hash.digest('hex');
    },
    extract: async (archive, inner, dest) => {
      // Extract beside the destination, then rename: a crash never leaves a
      // half-written file at the path `exists()` trusts.
      const dir = fs.mkdtempSync(path.join(path.dirname(dest), '.extract-'));
      try {
        await new Promise<void>((resolve, reject) => {
          execFile('tar', ['-xzf', archive, '-C', dir, inner], (err) => (err ? reject(err) : resolve()));
        });
        // Executable BEFORE the rename: a file at `dest` is trusted as complete, so it must
        // never exist there without its mode (a crash in between left one that could not run).
        fs.chmodSync(path.join(dir, inner), 0o755);
        fs.renameSync(path.join(dir, inner), dest);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    exists: (p) => fs.existsSync(p),
    run: (bin, args, timeoutMs = VERSION_TIMEOUT_MS) =>
      new Promise((resolve, reject) => {
        // No auto-update from a `--version` of the user's own binary: Yuri never updates it.
        execFile(bin, args, { timeout: timeoutMs, env: { ...process.env, AGENT_WATCH_SKIP: '1', OPENCODE_DISABLE_AUTOUPDATE: '1' } }, (err, stdout, stderr) =>
          err ? reject(err) : resolve(`${stdout}${stderr}`),
        );
      }),
    remove: (p) => fs.rmSync(p, { recursive: true, force: true }),
    pathDirs: () => (process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
  };
}
