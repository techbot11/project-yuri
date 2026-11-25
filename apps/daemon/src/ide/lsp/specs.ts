// apps/daemon/src/ide/lsp/specs.ts
//
// The three language servers Yuri IDE runs: gopls (Go), typescript-language-server (TS/JS) and jdtls
// (Java). A server already on the user's PATH is used as is; otherwise it is installed once, at a pinned
// version, under ~/.yuri/ide/lsp (never a floating "latest").

import fs from 'node:fs';
import path from 'node:path';
import { downloadVerified, extractTarGz, findByPrefix, pathExists, runCommand, which } from './install';

export const GOPLS_VERSION = 'v0.20.0';
export const TS_LS_VERSION = '5.1.3';
export const TYPESCRIPT_VERSION = '5.9.3';
export const JDTLS = {
  url: 'https://download.eclipse.org/jdtls/milestones/1.50.0/jdt-language-server-1.50.0-202509041425.tar.gz',
  sha256: '3292c5c33888f95ab0ff718e777ee94ff5496b8635a23a8844b876ee090ebdea',
};

export interface LspLaunch { command: string; args: string[]; initializationOptions?: unknown; env?: Record<string, string> }

export interface LspAdapter {
  id: string;
  languageIds: string[];
  detectToolchain(): Promise<{ ok: true } | { ok: false; detail: string }>;
  resolve(ctx: { projectPath: string; dataDir: string; lspDir: string; onProgress(detail: string): void }): Promise<LspLaunch>;
}

const gopls: LspAdapter = {
  id: 'gopls',
  languageIds: ['go'],
  async detectToolchain() {
    return (await which('gopls')) || (await which('go')) ? { ok: true } : { ok: false, detail: 'Go toolchain not found on PATH' };
  },
  async resolve({ onProgress }) {
    let bin = await which('gopls');
    if (!bin) {
      const go = await which('go');
      if (!go) throw new Error('Go toolchain not found on PATH');
      onProgress(`Installing gopls ${GOPLS_VERSION}…`);
      const res = await runCommand(go, ['install', `golang.org/x/tools/gopls@${GOPLS_VERSION}`]);
      if (res.code !== 0) throw new Error(`go install gopls failed: ${res.stderr.slice(0, 300)}`);
      bin = await which('gopls');
      if (!bin) {
        const gobin = (await runCommand(go, ['env', 'GOBIN'])).stdout.trim();
        const gopath = (await runCommand(go, ['env', 'GOPATH'])).stdout.trim();
        const dir = gobin || (gopath ? path.join(gopath, 'bin') : '');
        if (dir && (await pathExists(path.join(dir, 'gopls')))) bin = path.join(dir, 'gopls');
      }
      if (!bin) throw new Error('gopls installed but could not be located');
    }
    return { command: bin, args: [] };
  },
};

const typescript: LspAdapter = {
  id: 'typescript',
  languageIds: ['typescript', 'javascript'],
  async detectToolchain() {
    return (await which('typescript-language-server')) || (await which('npm')) ? { ok: true } : { ok: false, detail: 'npm not found on PATH' };
  },
  async resolve({ projectPath, lspDir, onProgress }) {
    let bin = await which('typescript-language-server');
    if (!bin) {
      const npm = await which('npm');
      if (!npm) throw new Error('npm not found on PATH');
      const dir = path.join(lspDir, 'typescript');
      bin = path.join(dir, 'node_modules', '.bin', 'typescript-language-server');
      if (!(await pathExists(bin))) {
        onProgress('Installing typescript-language-server…');
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'yuri-ide-lsp-typescript', private: true }));
        const res = await runCommand(npm, ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', dir,
          `typescript-language-server@${TS_LS_VERSION}`, `typescript@${TYPESCRIPT_VERSION}`]);
        if (res.code !== 0) throw new Error(`npm install typescript-language-server failed: ${res.stderr.slice(0, 300)}`);
      }
    }
    // The project's own TypeScript, when it has one, so diagnostics match its build.
    const tsserver = path.join(projectPath, 'node_modules', 'typescript', 'lib', 'tsserver.js');
    return { command: bin, args: ['--stdio'], ...((await pathExists(tsserver)) ? { initializationOptions: { tsserver: { path: tsserver } } } : {}) };
  },
};

const jdtls: LspAdapter = {
  id: 'jdtls',
  languageIds: ['java'],
  async detectToolchain() {
    return (await which('java')) ? { ok: true } : { ok: false, detail: 'Java (JDK) not found on PATH' };
  },
  async resolve({ dataDir, lspDir, onProgress }) {
    const java = await which('java');
    if (!java) throw new Error('Java (JDK) not found on PATH');
    const home = path.join(lspDir, 'jdtls');
    const plugins = path.join(home, 'plugins');
    let launcher = await findByPrefix(plugins, 'org.eclipse.equinox.launcher_', '.jar');
    if (!launcher) {
      onProgress('Downloading jdtls…');
      const tarball = path.join(lspDir, 'jdtls.tar.gz');
      await downloadVerified(JDTLS.url, tarball, JDTLS.sha256);
      onProgress('Extracting jdtls…');
      await extractTarGz(tarball, home);
      await fs.promises.rm(tarball, { force: true });
      launcher = await findByPrefix(plugins, 'org.eclipse.equinox.launcher_', '.jar');
      if (!launcher) throw new Error('jdtls launcher jar not found after extraction');
    }
    const workspace = path.join(dataDir, 'jdtls-workspace');
    await fs.promises.mkdir(workspace, { recursive: true });
    return {
      command: java,
      args: [
        '-Declipse.application=org.eclipse.jdt.ls.core.id1', '-Dosgi.bundles.defaultStartLevel=4',
        '-Declipse.product=org.eclipse.jdt.ls.core.product', '-Dlog.level=ALL', '-Xmx1G', '--add-modules=ALL-SYSTEM',
        '--add-opens', 'java.base/java.util=ALL-UNNAMED', '--add-opens', 'java.base/java.lang=ALL-UNNAMED',
        '-jar', launcher, '-configuration', path.join(home, 'config_mac'), '-data', workspace,
      ],
    };
  },
};

export const LSP_ADAPTERS: LspAdapter[] = [gopls, typescript, jdtls];
