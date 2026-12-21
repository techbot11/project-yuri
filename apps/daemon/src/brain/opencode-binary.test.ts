import { describe, expect, it, vi } from 'vitest';
import {
  BinaryError,
  OPENCODE_ARTIFACTS,
  OPENCODE_VERSION,
  brainBinaryPath,
  downloadTo,
  ensureBrainBinary,
  findInstalledOpencode,
  installedCandidates,
  minorDiffers,
  parseOpencodeVersion,
  realBinaryDeps,
  resolveBrainBinary,
  type BinaryDeps,
} from './opencode-binary';

const ART = OPENCODE_ARTIFACTS['darwin-arm64'];

function fakeDeps(over: Partial<BinaryDeps> = {}) {
  const deps = {
    platformKey: vi.fn(() => 'darwin-arm64' as const),
    download: vi.fn(async () => {}),
    sha256: vi.fn(async () => ART.sha256),
    extract: vi.fn(async () => {}),
    exists: vi.fn(() => false),
    run: vi.fn(async () => 'opencode v2.6.3\n'),
    remove: vi.fn(),
    pathDirs: vi.fn((): string[] => []),
    ...over,
  };
  return deps as typeof deps & BinaryDeps;
}

describe('parseOpencodeVersion', () => {
  it('strips the v', () => {
    expect(parseOpencodeVersion('opencode v2.1.2\n')).toBe('2.1.2');
    expect(parseOpencodeVersion('1.18.34')).toBe('1.18.34');
    expect(parseOpencodeVersion('garbage')).toBeNull();
  });

  it('keeps a pre-release suffix, so 2.1.2-beta is not the 2.1.2 pin', () => {
    expect(parseOpencodeVersion('opencode v2.1.2-beta.1\n')).toBe('2.1.2-beta.1');
    expect(parseOpencodeVersion('2.1.2+build.5')).toBe('2.1.2+build.5');
    expect(parseOpencodeVersion('12.1.2.3')).toBeNull();
    // A sentence-ending period is not part of the version.
    expect(parseOpencodeVersion('opencode 2.1.2.')).toBe('2.1.2');
  });
});

describe('brainBinaryPath', () => {
  it('is versioned under ~/.yuri/opencode', () => {
    expect(brainBinaryPath('/h')).toBe('/h/.yuri/opencode/2.6.3/opencode');
  });
});

describe('artifact table', () => {
  it('pins both mac targets to npm tarballs', () => {
    expect(OPENCODE_VERSION).toBe('2.6.3');
    for (const [target, a] of Object.entries(OPENCODE_ARTIFACTS)) {
      expect(a.url).toBe(`https://registry.npmjs.org/@opencode/cli-${target}/-/cli-${target}-2.6.3.tgz`);
      expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(a.inner).toBe('package/bin/opencode');
    }
  });
});

describe('installedCandidates', () => {
  it("looks in the installer's ~/.opencode/bin first, then the PATH, once each", () => {
    expect(installedCandidates('/h', ['/usr/local/bin', '/h/.opencode/bin', '/opt/homebrew/bin', '/usr/local/bin'])).toEqual([
      '/h/.opencode/bin/opencode',
      '/usr/local/bin/opencode',
      '/opt/homebrew/bin/opencode',
    ]);
  });

  it("never counts Yuri's own fetched build, or a relative PATH entry, as installed", () => {
    expect(installedCandidates('/h', ['/h/.yuri/opencode/2.6.3', '.', '', 'bin'])).toEqual(['/h/.opencode/bin/opencode']);
  });
});

describe('findInstalledOpencode', () => {
  const INSTALLED = '/h/.opencode/bin/opencode';

  it("finds the user's opencode 2.x and reports its own version", async () => {
    const deps = fakeDeps({ exists: vi.fn((p: string) => p === INSTALLED), run: vi.fn(async () => 'opencode v2.9.1\n') });
    expect(await findInstalledOpencode('/h', deps)).toEqual({ bin: INSTALLED, version: '2.9.1', source: 'installed' });
    expect(deps.run).toHaveBeenCalledWith(INSTALLED, ['--version'], expect.any(Number));
  });

  it('passes over a v1 or a pre-release and takes the next 2.x on the PATH', async () => {
    const said: Record<string, string> = {
      [INSTALLED]: 'opencode v1.14.2',
      '/a/opencode': '0.0.0-beta-19507',
      '/b/opencode': '2.7.0-beta.1',
      '/c/opencode': '2.7.0',
    };
    const deps = fakeDeps({
      exists: vi.fn(() => true),
      pathDirs: vi.fn(() => ['/a', '/b', '/c']),
      run: vi.fn(async (bin: string) => said[bin]),
    });
    expect(await findInstalledOpencode('/h', deps)).toEqual({ bin: '/c/opencode', version: '2.7.0', source: 'installed' });
  });

  it('gives a binary that did not answer one longer try before passing over it', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { killed: true }))
      .mockResolvedValue('opencode v2.6.3');
    const deps = fakeDeps({ exists: vi.fn((p: string) => p === INSTALLED), run });
    expect(await findInstalledOpencode('/h', deps)).toMatchObject({ bin: INSTALLED, version: '2.6.3' });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][2]).toBeGreaterThan(run.mock.calls[0][2]);
  });

  it('is null when nothing is installed, and when what is there cannot run', async () => {
    expect(await findInstalledOpencode('/h', fakeDeps())).toBeNull();
    const broken = fakeDeps({ exists: vi.fn((p: string) => p === INSTALLED), run: vi.fn(async () => { throw new Error('EACCES'); }) });
    expect(await findInstalledOpencode('/h', broken)).toBeNull();
  });
});

describe('resolveBrainBinary', () => {
  it("uses the installed opencode and downloads nothing, whatever the pin is", async () => {
    const installed = '/h/.opencode/bin/opencode';
    const deps = fakeDeps({ exists: vi.fn((p: string) => p === installed), run: vi.fn(async () => 'opencode v2.40.0') });
    const states: string[] = [];
    expect(await resolveBrainBinary('/h', deps, (s) => states.push(s))).toEqual({ bin: installed, version: '2.40.0', source: 'installed' });
    expect(deps.download).not.toHaveBeenCalled();
    expect(states).toEqual(['ready']);
  });

  it('falls back to the pinned build when no opencode 2.x is installed', async () => {
    let extracted = false;
    const pinned = brainBinaryPath('/h');
    const deps = fakeDeps({
      exists: vi.fn((p: string) => p === pinned && extracted),
      extract: vi.fn(async () => { extracted = true; }),
    });
    const states: string[] = [];
    expect(await resolveBrainBinary('/h', deps, (s) => states.push(s))).toEqual({ bin: pinned, version: OPENCODE_VERSION, source: 'pinned' });
    expect(deps.download).toHaveBeenCalledTimes(1);
    expect(states).toEqual(['downloading', 'ready']);
  });
});

describe('minorDiffers', () => {
  it('ignores the patch', () => {
    expect(minorDiffers('2.6.3', '2.6.9')).toBe(false);
    expect(minorDiffers('2.6.3', '2.7.0')).toBe(true);
    expect(minorDiffers('2.6.3', '3.6.3')).toBe(true);
  });
});

describe('ensureBrainBinary', () => {
  it('reuses an existing binary that reports the pinned version', async () => {
    const deps = fakeDeps({ exists: vi.fn(() => true) });
    const states: string[] = [];
    const bin = await ensureBrainBinary('/h', deps, (s) => states.push(s));
    expect(bin).toBe('/h/.yuri/opencode/2.6.3/opencode');
    expect(deps.download).not.toHaveBeenCalled();
    expect(states).not.toContain('downloading');
  });

  it('downloads, verifies checksum and extracts', async () => {
    let extracted = false;
    const deps = fakeDeps({
      exists: vi.fn(() => extracted),
      extract: vi.fn(async () => {
        extracted = true;
      }),
    });
    const states: string[] = [];
    const bin = await ensureBrainBinary('/h', deps, (s) => states.push(s));
    expect(bin).toBe('/h/.yuri/opencode/2.6.3/opencode');
    expect(deps.download).toHaveBeenCalledWith(ART.url, '/h/.yuri/opencode/2.6.3/.download');
    expect(deps.extract).toHaveBeenCalledWith('/h/.yuri/opencode/2.6.3/.download', ART.inner, bin);
    expect(states).toEqual(['downloading', 'ready']);
  });

  it('rejects a checksum mismatch and deletes the download', async () => {
    const deps = fakeDeps({ sha256: vi.fn(async () => 'deadbeef') });
    const err = await ensureBrainBinary('/h', deps).catch((e) => e);
    expect(err).toBeInstanceOf(BinaryError);
    expect(err.code).toBe('checksum');
    expect(deps.remove).toHaveBeenCalledWith('/h/.yuri/opencode/2.6.3/.download');
    expect(deps.extract).not.toHaveBeenCalled();
  });

  it('rejects a binary whose --version is not the pin', async () => {
    let extracted = false;
    const deps = fakeDeps({
      exists: vi.fn(() => extracted),
      extract: vi.fn(async () => {
        extracted = true;
      }),
      run: vi.fn(async () => 'opencode v2.2.0'),
    });
    const err = await ensureBrainBinary('/h', deps).catch((e) => e);
    expect(err).toBeInstanceOf(BinaryError);
    expect(err.code).toBe('version');
    expect(deps.remove).toHaveBeenCalledWith('/h/.yuri/opencode/2.6.3/opencode');
  });

  it('rejects a 2.6.3 pre-release as not the pin', async () => {
    let extracted = false;
    const deps = fakeDeps({
      exists: vi.fn(() => extracted),
      extract: vi.fn(async () => { extracted = true; }),
      run: vi.fn(async () => 'opencode v2.6.3-beta'),
    });
    const err = await ensureBrainBinary('/h', deps).catch((e) => e);
    expect(err.code).toBe('version');
    expect(err.message).toContain('2.6.3-beta');
  });

  it('a binary missing after extraction is its own error, not a version mismatch', async () => {
    const deps = fakeDeps({ exists: vi.fn(() => false) });
    const err = await ensureBrainBinary('/h', deps).catch((e) => e);
    expect(err).toBeInstanceOf(BinaryError);
    expect(err.code).toBe('missing');
    expect(deps.run).not.toHaveBeenCalled();
  });

  it("gives a fresh binary's first --version a longer second try before giving up on it", async () => {
    // macOS scans a newly downloaded binary on its first exec; under startup load that can
    // outlast the first check's timeout even though the binary is fine.
    let extracted = false;
    const run = vi
      .fn<(bin: string, args: string[], timeoutMs?: number) => Promise<string>>()
      .mockRejectedValueOnce(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }))
      .mockResolvedValue('opencode v2.6.3\n');
    const deps = fakeDeps({
      exists: vi.fn(() => extracted),
      extract: vi.fn(async () => {
        extracted = true;
      }),
      run,
    });
    await expect(ensureBrainBinary('/h', deps)).resolves.toBe('/h/.yuri/opencode/2.6.3/opencode');
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][2]).toBeGreaterThan(run.mock.calls[0][2] ?? 0);
    expect(deps.remove).not.toHaveBeenCalledWith('/h/.yuri/opencode/2.6.3/opencode');
  });

  it('names the real reason when a fresh binary never reports a version', async () => {
    let extracted = false;
    const deps = fakeDeps({
      exists: vi.fn(() => extracted),
      extract: vi.fn(async () => {
        extracted = true;
      }),
      run: vi.fn(async () => {
        throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
      }),
    });
    const err = await ensureBrainBinary('/h', deps).catch((e) => e);
    expect(err.code).toBe('version');
    expect(err.message).toContain('EACCES');
  });

  it('does not retry a run that succeeded without a version, and says what it printed', async () => {
    let extracted = false;
    const run = vi.fn(async () => `  some banner text\n${'x'.repeat(500)}`);
    const deps = fakeDeps({
      exists: vi.fn(() => extracted),
      extract: vi.fn(async () => {
        extracted = true;
      }),
      run,
    });
    const err = await ensureBrainBinary('/h', deps).catch((e) => e);
    expect(err.code).toBe('version');
    expect(run).toHaveBeenCalledTimes(1);
    expect(err.message).not.toContain('undefined');
    expect(err.message).toContain('some banner text');
    expect(err.message.length).toBeLessThan(300);
  });

  it('refuses an unsupported platform', async () => {
    const deps = fakeDeps({ platformKey: vi.fn(() => null) });
    const err = await ensureBrainBinary('/h', deps).catch((e) => e);
    expect(err.code).toBe('unsupported_platform');
    expect(deps.download).not.toHaveBeenCalled();
  });

  it('re-downloads when the existing binary is a different version', async () => {
    let extracted = false;
    const run = vi
      .fn<(bin: string, args: string[]) => Promise<string>>()
      .mockResolvedValueOnce('opencode v2.0.0')
      .mockResolvedValue('opencode v2.6.3');
    const deps = fakeDeps({
      exists: vi.fn(() => true),
      extract: vi.fn(async () => {
        extracted = true;
      }),
      run,
    });
    await ensureBrainBinary('/h', deps);
    expect(extracted).toBe(true);
    expect(deps.download).toHaveBeenCalledTimes(1);
  });
});

describe('realBinaryDeps().extract', () => {
  it('places the binary already executable (mode set before the rename)', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-x-'));
    try {
      fs.mkdirSync(path.join(root, 'src', 'package', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src', 'package', 'bin', 'opencode'), '#!/bin/sh\n', { mode: 0o644 });
      const archive = path.join(root, 'a.tgz');
      execFileSync('tar', ['-czf', archive, '-C', path.join(root, 'src'), 'package']);
      fs.mkdirSync(path.join(root, 'out'));
      const dest = path.join(root, 'out', 'opencode');
      await realBinaryDeps().extract(archive, 'package/bin/opencode', dest);
      expect(fs.statSync(dest).mode & 0o777).toBe(0o755);
      expect(fs.readdirSync(path.join(root, 'out'))).toEqual(['opencode']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('downloadTo', () => {
  // A local server stands in for the registry: it answers, trickles, or hangs as each case needs.
  async function serve(handler: import('node:http').RequestListener) {
    const http = await import('node:http');
    const srv = http.createServer(handler);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const { port } = srv.address() as import('node:net').AddressInfo;
    return {
      url: `http://127.0.0.1:${port}/x.tgz`,
      close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }),
    };
  }
  const tmpFile = async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-dl-')), 'out');
  };

  it('writes the body to the destination', async () => {
    const s = await serve((_req, res) => { res.end('hello'); });
    try {
      const dest = await tmpFile();
      await downloadTo(s.url, dest, { connectMs: 1000, stallMs: 1000, totalMs: 5000 });
      expect((await import('node:fs')).readFileSync(dest, 'utf8')).toBe('hello');
    } finally { await s.close(); }
  });

  it('rejects, not hangs, when the server never answers', async () => {
    const s = await serve(() => { /* never responds */ });
    try {
      await expect(downloadTo(s.url, await tmpFile(), { connectMs: 200, stallMs: 1000, totalMs: 5000 })).rejects.toThrow(/no response within/);
    } finally { await s.close(); }
  });

  it('rejects a download that stalls mid-body', async () => {
    const s = await serve((_req, res) => { res.writeHead(200, { 'content-length': '1000' }); res.write('part'); });
    try {
      await expect(downloadTo(s.url, await tmpFile(), { connectMs: 1000, stallMs: 200, totalMs: 5000 })).rejects.toThrow(/stalled/);
    } finally { await s.close(); }
  });

  it('rejects a download that trickles past the overall cap', async () => {
    const s = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': '100000' });
      const t = setInterval(() => res.write('x'), 50);
      res.on('close', () => clearInterval(t));
    });
    try {
      await expect(downloadTo(s.url, await tmpFile(), { connectMs: 1000, stallMs: 500, totalMs: 400 })).rejects.toThrow(/took longer than/);
    } finally { await s.close(); }
  });

  it('rejects an HTTP error', async () => {
    const s = await serve((_req, res) => { res.statusCode = 404; res.end(); });
    try {
      await expect(downloadTo(s.url, await tmpFile(), { connectMs: 1000, stallMs: 1000, totalMs: 5000 })).rejects.toThrow(/HTTP 404/);
    } finally { await s.close(); }
  });
});
