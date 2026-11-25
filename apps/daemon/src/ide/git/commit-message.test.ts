import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeProjectSlug } from '@yuri/agent-watch/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitMessagePrompt, generateCommitMessage, stripCodeFence } from './commit-message';

let root: string;
let home: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });

interface Call { file: string; args: string[]; env: NodeJS.ProcessEnv; stdin: string; cwd: string }

/** A fake `claude` child: records the call, then exits with `code` after printing `out` / `err`. */
function fakeSpawn(out: string, code = 0, err = '') {
  const calls: Call[] = [];
  const spawn = ((file: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => {
    const child = new EventEmitter() as any;
    const call: Call = { file, args, env: opts.env, stdin: '', cwd: opts.cwd };
    calls.push(call);
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write: (d: string) => { call.stdin += d; }, end: () => {
      setTimeout(() => {
        if (out) child.stdout.emit('data', Buffer.from(out));
        if (err) child.stderr.emit('data', Buffer.from(err));
        child.emit('close', code);
      }, 1);
    } };
    child.kill = () => true;
    return child;
  }) as any;
  return { spawn, calls };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yide-cm-')));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yide-cm-home-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com'); git('config', 'user.name', 'T'); git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  git('add', '.'); git('commit', '-qm', 'init');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

describe('AI commit message', { timeout: 30_000 }, () => {
  it('prompt holds the branch and truncates long diffs', () => {
    const p = commitMessagePrompt('x'.repeat(70_000), 'feat/y');
    expect(p).toContain('Branch: feat/y');
    expect(p).toContain('conventional-commit subject line');
    expect(p).toContain('... [diff truncated]');
    expect(p.length).toBeLessThan(61_000);
  });

  it('argv uses haiku, no tools, the prompt on stdin', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
    git('add', '.');
    const f = fakeSpawn('fix: change a\n');
    const r = await generateCommitMessage(root, { spawn: f.spawn, claude: () => '/bin/claude', home });
    expect(r).toEqual({ ok: true, message: 'fix: change a' });
    const c = f.calls[0]!;
    expect(c.file).toBe('/bin/claude');
    expect(c.args.slice(0, 13)).toEqual(['-p', '--model', 'haiku', '--max-turns', '1', '--output-format', 'text', '--tools', '', '--strict-mcp-config', '--setting-sources', 'user', '--session-id']);
    expect(c.args).toHaveLength(14);
    expect(c.cwd).not.toBe(root);   // a neutral folder: the repo's own .claude/ hooks never load
    expect(fs.existsSync(c.cwd)).toBe(false);
    expect(c.stdin).toContain('+two');
    expect(c.env.AGENT_WATCH_SKIP).toBe('1');
    expect(c.env.ECC_GATEGUARD).toBe('off');
  });

  it('uses the working tree and untracked files when nothing is staged', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
    fs.writeFileSync(path.join(root, 'new.txt'), 'n\n');
    const f = fakeSpawn('chore: x');
    await generateCommitMessage(root, { spawn: f.spawn, claude: () => '/bin/claude', home });
    expect(f.calls[0]!.stdin).toContain('+two');
    expect(f.calls[0]!.stdin).toContain('# - new.txt');
  });

  it('strips a code fence', () => {
    expect(stripCodeFence('```text\nfeat: a\n```')).toBe('feat: a');
    expect(stripCodeFence('  feat: b  ')).toBe('feat: b');
  });

  it('no changes → No changes to summarize.', async () => {
    const f = fakeSpawn('x');
    expect(await generateCommitMessage(root, { spawn: f.spawn, claude: () => '/bin/claude', home })).toEqual({ ok: false, message: 'No changes to summarize.' });
    expect(f.calls).toHaveLength(0);
  });

  it('missing claude → install message; not a repo → says so', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
    expect(await generateCommitMessage(root, { spawn: fakeSpawn('x').spawn, claude: () => null, home })).toEqual({ ok: false, message: 'Install Claude Code to generate commit messages.' });
    expect((await generateCommitMessage(home, { spawn: fakeSpawn('x').spawn, claude: () => '/bin/claude', home })).message).toBe('Not a git repository');
  });

  it('non-zero exit → its stderr; empty output → says so', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
    expect(await generateCommitMessage(root, { spawn: fakeSpawn('', 1, 'not logged in').spawn, claude: () => '/bin/claude', home })).toEqual({ ok: false, message: 'not logged in' });
    expect(await generateCommitMessage(root, { spawn: fakeSpawn('  ').spawn, claude: () => '/bin/claude', home })).toEqual({ ok: false, message: 'Claude returned an empty response.' });
  });

  it('removes the transcript file', async () => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'two\n');
    const f = fakeSpawn('fix: a');
    let dir = '';
    const orig = f.spawn;
    const spawn = ((file: string, args: string[], opts: any) => {
      dir = path.join(home, '.claude', 'projects', claudeProjectSlug(fs.realpathSync(opts.cwd)));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${args[args.length - 1]}.jsonl`), '{}\n');
      return orig(file, args, opts);
    }) as any;
    await generateCommitMessage(root, { spawn, claude: () => '/bin/claude', home });
    expect(fs.existsSync(dir)).toBe(false);
  });
});
