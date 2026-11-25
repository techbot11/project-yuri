// apps/daemon/src/ide/git/commit-message.ts
//
// "Generate commit message with AI" in the Git panel: one `claude -p` run on the cheapest model, no tools,
// no MCP servers, one turn, the diff on stdin (never argv). It runs in an empty temp folder with the user's
// settings only (`--setting-sources user`): a cloned repo's own `.claude/` hooks or CLAUDE.md must not run or
// steer anything just because the user asked for a message. The throwaway transcript is deleted afterwards.
// No Gemini call.

import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeProjectSlug } from '@yuri/agent-watch/node';
import { findExecutable } from '../../system-path';
import { ideChildEnv } from '../env';
import { runGit } from './git';

const MAX_DIFF_CHARS = 60_000;
const TIMEOUT_MS = 60_000;

export function commitMessagePrompt(diff: string, branch: string): string {
  const cut = diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated]\n` : diff;
  return [
    'Write ONE conventional-commit subject line (<=72 chars, no trailing period, no quotes, no backticks, no preamble) for this staged diff.',
    branch ? `Branch: ${branch}` : '',
    '',
    cut,
  ].filter((l, i) => l !== '' || i === 2).join('\n');
}

export function stripCodeFence(raw: string): string {
  const t = raw.trim();
  const m = /^```(?:[\w-]+)?\n?([\s\S]*?)\n?```$/.exec(t);
  return (m ? m[1]! : t).trim();
}

/** The staged diff; with nothing staged, the working tree against HEAD plus the untracked file names. */
export async function collectDiff(root: string): Promise<string> {
  const staged = await runGit(root, ['diff', '--cached', '--no-color'], { allowFailure: true });
  if (staged.code !== 0) throw new Error((staged.stderr || 'failed to read staged diff').trim());
  if (staged.stdout.trim()) return staged.stdout;
  let diff = '';
  const work = await runGit(root, ['diff', 'HEAD', '--no-color'], { allowFailure: true });
  if (work.code === 0) diff = work.stdout;
  const untracked = await runGit(root, ['ls-files', '--others', '--exclude-standard'], { allowFailure: true });
  const names = untracked.code === 0 ? untracked.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : [];
  if (names.length) diff = `${diff}\n\n# Untracked (new) files:\n${names.map((p) => `# - ${p}`).join('\n')}\n`;
  return diff;
}

export async function generateCommitMessage(root: string, d: {
  spawn?: typeof nodeSpawn;
  claude?: () => string | null;
  home?: string;
} = {}): Promise<{ ok: boolean; message: string }> {
  const inside = await runGit(root, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return { ok: false, message: 'Not a git repository' };
  let diff: string;
  try { diff = await collectDiff(root); } catch (e) { return { ok: false, message: (e as Error).message }; }
  if (!diff.trim()) return { ok: false, message: 'No changes to summarize.' };
  const claude = (d.claude ?? (() => findExecutable('claude')))();
  if (!claude) return { ok: false, message: 'Install Claude Code to generate commit messages.' };
  const branch = (await runGit(root, ['symbolic-ref', '--short', 'HEAD'], { allowFailure: true })).stdout.trim();

  const sessionId = randomUUID();
  const args = ['-p', '--model', 'haiku', '--max-turns', '1', '--output-format', 'text', '--tools', '', '--strict-mcp-config', '--setting-sources', 'user', '--session-id', sessionId];
  const spawn = d.spawn ?? nodeSpawn;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'yuri-ide-commit-'));
  try {
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(claude, args, {
        cwd,
        env: ideChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0', ECC_GATEGUARD: 'off' }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
      child.stdout!.on('data', (b: Buffer) => { stdout += b.toString(); });
      child.stderr!.on('data', (b: Buffer) => { stderr += b.toString(); });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error((stderr || stdout || `claude exited with code ${code}`).trim()));
      });
      child.stdin!.write(commitMessagePrompt(diff, branch));
      child.stdin!.end();
    });
    const message = stripCodeFence(out);
    return message ? { ok: true, message } : { ok: false, message: 'Claude returned an empty response.' };
  } catch (e) {
    return { ok: false, message: (e as Error).message || 'claude invocation failed' };
  } finally {
    const home = d.home ?? os.homedir();
    for (const dir of new Set([cwd, fs.realpathSync(cwd)])) {
      try { fs.unlinkSync(path.join(home, '.claude', 'projects', claudeProjectSlug(dir), `${sessionId}.jsonl`)); } catch { /* none written */ }
      try { fs.rmdirSync(path.join(home, '.claude', 'projects', claudeProjectSlug(dir))); } catch { /* not empty or absent */ }
    }
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* gone */ }
  }
}
