import { describe, expect, it } from 'vitest';
import { normalizeRequest } from './hard-lines';
import { inspectUnsandboxedShell, parsePlain } from './plain-shell';

const H = '/home/u';
const ctx = { folders: ['/repo'], home: H };
const inspect = (command: string, c = ctx, cwd = '/repo', realpath: (v: string) => string = (v) => v) =>
  inspectUnsandboxedShell(normalizeRequest('Bash', { command }, cwd, H), c, realpath);
const asks = (command: string, c = ctx, cwd = '/repo') => {
  const r = inspect(command, c, cwd);
  return 'ask' in r ? r.ask : null;
};

describe('parsePlain', () => {
  it('reads plain words, whole-word quotes and a quoted flag value', () => {
    const r = parsePlain(`grep -rn "foo bar" --include='*.ts' src | head -5`);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.parts.map((p) => p.words.map((w) => w.text))).toEqual([['grep', '-rn', 'foo bar', '--include=*.ts', 'src'], ['head', '-5']]);
  });
  it('splits on ; && || | and newlines, and drops harmless redirects', () => {
    const r = parsePlain('ls -la 2>&1 | head\necho a && pwd; git status 2>/dev/null || echo no');
    if (!r.ok) throw new Error(r.reason);
    expect(r.parts.map((p) => p.words.map((w) => w.text).join(' '))).toEqual(['ls -la', 'head', 'echo a', 'pwd', 'git status', 'echo no']);
    expect(r.parts.every((p) => p.writes.length === 0)).toBe(true);
  });
  it('keeps a redirect to a file as a write', () => {
    const r = parsePlain('echo hi > notes.md');
    if (!r.ok) throw new Error(r.reason);
    expect(r.parts[0]!.writes).toEqual(['notes.md']);
  });
  it.each([
    'cat $X', 'cat "$HOME"/x', 'cat "${HOME}/x"', 'echo `id`', 'echo $(id)', 'cat <file', 'cat < file', 'ls & rm x', 'ls |& cat',
    'cat a\\b', 'cat ~/.yu"r"i/x', "echo 'a'b", "echo ''$X''", "cat $'x'", 'cat ~other/x', 'cat a~b', 'ls (a)', 'ls {a,b}', 'echo a # c',
    'echo a #b', 'echo !x', 'FOO=1 ls', 'export A=1', 'unset HOME', 'source x.sh', '. x.sh', 'eval ls', 'exec ls',
    'cat "a', "cat 'a", 'echo "a\\"b"', 'ls >| x', 'cat a\\\nb', 'echo a\r',
  ])('refuses %j', (command) => {
    expect(parsePlain(command).ok).toBe(false);
  });
});

describe('an unsandboxed command must be plain and stay in its folders', () => {
  it.each([
    // The reviewer's proven bypasses of the first, deny-list version (2026-12-22).
    'cat <~/.yuri/daemon-token', 'cat </home/u/.yuri/daemon-token', 'cat <~/.ssh/id_rsa', 'cat <.env',
    'cat "$HOME"/.yuri/daemon-token', 'cat "${HOME}"/.yuri/daemon-token', 'cat ~/.yu"r"i/daemon-token', 'cat ~/.yur\\i/daemon-token', 'cat .en\\v',
    "cat $'/home/u/.yuri/daemon-token'", 'cat ~/.yur(i)/daemon-token', 'cat "/home/u/Library/Application Support/../../.yuri/daemon-token"',
    'file --files-from=/home/u/.yuri/daemon-token', 'file -f/home/u/.yuri/daemon-token', 'git status --pathspec-from-file=/home/u/.yuri/daemon-token',
    'git blame --contents=/home/u/.yuri/opencode-brain.password a.ts', 'cat .env*', 'cat ~/.yuri/logs/.*/daemon-token', 'cat ~/.yuri/workspace/.*/config.json',
    'cat /System/Volumes/Data/Users/u/.yuri/daemon-token', 'grep -r x /System/Volumes/Data/Users/u', "echo ''$OPENCODE_PASSWORD''", "echo 'a'$GITHUB_TOKEN'b'",
    'find . -e\\xec touch /tmp/x {} +', 'find . -maxdepth 0 -"exec" sh /repo/x.sh {} +', 'find . -del\\ete',
    'sort "-o" /home/u/.zshrc /repo/payload', 'echo payload\nuniq - /home/u/.zshrc', 'git diff "--output=/home/u/.zshrc"',
    'git log --outpu\\t=/home/u/.zshrc -1', 'tree -oa /home/u/.zshrc', 'ls & rm -rf /repo/src', 'echo a & node /repo/x.js',
    "echo a # it's\nrm -rf /repo/src #'", 'cat ~/.yu\\\nri/daemon-token', 'cat ../../../../.yuri/daemon-token', 'HOME=/home/u/.yuri; cat ~/daemon-token',
    "export GIT_EXTERNAL_DIFF='sh /repo/x.sh'; git diff", 'export RIPGREP_CONFIG_PATH=/repo/.rgrc; rg foo p.sh',
    // The same idea, other shapes.
    'grep -r token ~', 'grep -r x /home/u', 'ls -R /', 'cat ~/*', 'cat ~/.yur*/daemon-token', 'cat /ho*/u/.ssh/id_rsa', 'ls ../../home/u',
    'cat ~/Documents/taxes.txt', 'cat /etc/passwd', 'cat ~/.zsh_history', 'cat ~/.claude/.credentials.json', 'cat src/*/../../../etc/passwd',
    'ls .*', 'cat ~/.yuri/daemon-token', 'cat ~/.yuri/config.json', 'sqlite3 ~/.yuri/yuri.db .tables', 'ls ~/.yuri/opencode-home/data/opencode/tool-output',
    'cd /tmp && ls', 'cd ~/.ssh\ncat id_rsa', 'echo x > ~/.yuri/logs/a.log', 'echo x > /tmp/out.txt', 'cat ~/.yuri/logs/../daemon-token',
  ])('asks: %j', (command) => {
    expect(asks(command)).toEqual(expect.any(String));
  });

  it.each([
    ['ls -la', 'ls -la'], ['cat /repo/a.ts', 'cat /repo/a.ts'], ['git status --short | head -50', 'git status --short\nhead -50'],
    ['find /repo -type f -name "*.log" -not -path "*/node_modules/*" 2>/dev/null | head -80', 'find /repo -type f -name *.log -not -path */node_modules/*\nhead -80'],
    ['echo "---APPS---"; ls apps', 'echo ---APPS---\nls apps'], ['ls *.ts 2>&1', 'ls *.ts'], ['grep -rn "foo bar" src', 'grep -rn foo_bar src'],
    ["git log --format='%h, %s' -5", 'git log --format=%h,_%s -5'], ['cd apps/daemon && ls ../desktop-ui', 'ls ../desktop-ui'],
    ['tail -60 ~/.yuri/logs/opencode-brain.log', 'tail -60 ~/.yuri/logs/opencode-brain.log'], ['ls ~/.yuri/jobs/*.log', 'ls ~/.yuri/jobs/*.log'],
    ['cat ~/.yuri/opencode-home/data/opencode/tool-output/tool_0123456789ab', 'cat ~/.yuri/opencode-home/data/opencode/tool-output/tool_0123456789ab'],
    ['sqlite3 a.db .tables', 'sqlite3 a.db .tables'], ['node scripts/x.js', 'node scripts/x.js'], ['wc -l src/a.ts src/b.ts', 'wc -l src/a.ts src/b.ts'],
  ])('lets %j through as %j', (command, canonical) => {
    expect(inspect(command)).toEqual({ canonical, writes: false });
  });

  it('hands the rules the dequoted words, so a quoted option is seen as the option it is', () => {
    expect(inspect('rg "--pre" /repo/x.sh foo .')).toEqual({ canonical: 'rg --pre /repo/x.sh foo .', writes: false });
    expect(inspect('sort "-o" out a')).toEqual({ canonical: 'sort -o out a', writes: false });
    expect(inspect("find . '-delete'")).toEqual({ canonical: 'find . -delete', writes: false });
  });
  it('passes a write inside the folder on, marked as a write (no rule may allow it)', () => {
    expect(inspect('echo hi > notes.md')).toEqual({ canonical: 'echo hi', writes: true });
  });
  it('follows cd for the paths after it', () => {
    expect(asks('cd apps/daemon && cat ../../../etc/passwd')).toMatch(/outside its folders/);
    expect(asks('cd apps && cat ../a.ts')).toBeNull();
  });
  it('a symlink in the folder that points out of it asks', () => {
    const r = inspect('cat link/notes', ctx, '/repo', (v) => v.replace('/repo/link', '/home/u/.yuri'));
    expect(r).toMatchObject({ ask: expect.any(String) });
  });
  it('asks when the run itself sits in the home folder or above it', () => {
    expect(asks('ls', { folders: [H], home: H }, H)).toMatch(/home folder/);
    expect(asks('ls', { folders: ['/'], home: H }, '/')).toMatch(/home folder/);
  });
  it('a specialist with no folders works in ~/.yuri/workspace', () => {
    const none = { folders: [] as string[], home: H };
    expect(inspect('ls -la', none, `${H}/.yuri/workspace`)).toEqual({ canonical: 'ls -la', writes: false });
    expect(asks('cat ../daemon-token', none, `${H}/.yuri/workspace`)).toEqual(expect.any(String));
  });
  it('is only about shell', () => {
    expect(inspectUnsandboxedShell(normalizeRequest('Read', { file_path: '/home/u' }, '/repo', H), ctx, (v) => v)).toEqual({ canonical: '', writes: false });
  });
});
