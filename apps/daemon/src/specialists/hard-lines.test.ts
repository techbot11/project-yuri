import { describe, expect, it } from 'vitest';
import { hardLine, normalizeRequest, splitCommand, type JudgeRequest } from './hard-lines';

const home = '/Users/u';
const folders = ['/work/project'];
const realpath = (value: string) => value.replace('/work/project/link', '/Users/u');
const request = (command: string): JudgeRequest => ({
  kind: 'shell', tool: 'Bash', target: command, command, paths: [], cwd: '/work/project',
});
const context = { folders, home };

const hardCommands = [
  'rm -rf build', 'rmdir build', 'git clean -fd', 'git reset --hard',
  'git checkout -- src/a', 'git branch -D old', 'git push origin main',
  'gh pr create', 'gh release create v1', 'npm publish', 'pnpm publish',
  'yarn publish', 'docker push app', 'npm install', 'pnpm add foo',
  'yarn install', 'sudo echo x', 'kill 123', 'pkill node', 'launchctl unload x',
  'osascript x.scpt', 'curl https://x.test', 'wget https://x.test', 'ssh host',
  'scp x host:/tmp', 'rsync x host:/tmp', 'nc host 80', 'open https://x.test',
  'security find-generic-password', 'op item list', 'cat .env', 'cat .env.local',
  'cat key.pem', 'cat id.key', 'cat ~/.ssh/id_rsa', 'cat ~/.aws/config',
  'cat ~/.yuri/daemon-token', 'cat ~/.config/opencode/config.json',
  'pnpm test && git push', 'npm run x; rm -rf dist', 'echo x | curl x',
  'FOO=1 git push', 'cd /tmp && rm x', 'echo $(curl x)', 'echo `whoami`',
  'eval rm -rf x', 'bash -c "echo ok"', 'cat <<EOF\nx\nEOF', 'echo x | sh',
  'node -e "x"', 'env rm -rf x', 'command rm x', 'nohup rm x', '/bin/rm x',
  '\\rm x', 'xargs rm', 'ls | xargs rm -rf', 'find . -delete',
  'find . -exec rm {} \\', 'find . -execdir rm {} \\', 'find . -ok rm {} \\',
  'find . -okdir rm {} \\', 'python -c "print(1)"', 'python3 -c "print(1)"',
  'perl -e "print 1"', 'perl -E "say 1"', 'perl -pi -e "s/a/b/" x',
  'ruby -e "puts 1"', 'node --eval "x"', 'node -p "x"', 'node --print "x"',
  'deno eval "x"', 'bun -e "x"', 'osascript -e "x"', 'awk "{system(\"id\")}" x',
  'fish -c "id"', 'dash -c "id"', 'ksh -c "id"', 'tcsh -c "id"',
  'source ~/.zshrc', '. ~/.zshrc', 'echo x >/Users/u/.zshrc',
  'echo x>>/Users/u/.zshrc', 'cmd 2>/Users/u/.zshrc', 'sed -i \'\' s/a/b/ /etc/hosts',
  'cp a ../../outside', 'tee -a /tmp/x', 'dd if=a of=/tmp/b', 'touch ../outside.txt',
  'git -C /tmp push', 'git --git-dir=x push', 'git -c k=v push', 'git clone https://x',
  'git fetch', 'git pull', 'git submodule update', 'git remote add origin https://x', 'git ls-remote',
  'pip install x', 'pip3 install x', 'pipx install x', 'uv pip install x', 'uv add x', 'uvx x',
  'brew install x', 'brew upgrade x', 'brew reinstall x', 'brew tap user/repo', 'gem install x',
  'cargo install x', 'go install x', 'go get x', 'npx some-pkg', 'pnpm dlx x', 'yarn dlx x',
  'bunx x', 'bun add x', 'bun install', 'deno install x', 'composer require x',
  'composer install', 'mint install x', 'docker run -v /:/h x', 'docker exec x sh',
  'docker build .', 'docker compose up', 'podman run x', 'vim -c ":!rm -rf ~" f',
  'nvim +":!rm -rf ~" f', 'vi --cmd ":!id" f', 'ex +":!id" f',
  'emacs --eval x', 'emacs -batch x', 'git config core.pager x',
  'git config core.editor x', 'git config core.sshCommand x', 'git config alias.foo x',
  'git -c core.pager=x log',
];
const harmlessCommands = [
  'git status', 'pnpm test', 'rg foo', 'cat src/a.ts', 'ls', 'git diff', 'git log -1',
  'grep foo x', 'go test ./...', 'cargo test', 'pytest', 'echo rm', 'gh auth status',
  'echo install', 'open README.md', 'find . -name src', 'echo x >/dev/null',
  'docker ps', 'podman images', 'git log --oneline', 'sh script.sh', 'make deploy', 'pnpm exec vitest run',
];

describe('hardLine', () => {
  it.each(hardCommands)('marks %s for user review', (command) => {
    expect(hardLine(request(command), context, realpath)).not.toBeNull();
  });
  it.each(harmlessCommands)('does not mark harmless command %s', (command) => {
    expect(hardLine(request(command), context, realpath)).toBeNull();
  });
  it('has at least 60 hard-line table rows and harmless twins', () => {
    expect(hardCommands.length).toBeGreaterThanOrEqual(60);
    expect(harmlessCommands.length).toBeGreaterThanOrEqual(5);
  });
  it('rejects writes through dot-dot and symlink escapes', () => {
    expect(hardLine({ ...request(''), kind: 'edit', paths: ['/work/project/../secret'] }, context, realpath)).not.toBeNull();
    expect(hardLine({ ...request(''), kind: 'edit', paths: ['/work/project/link/file'] }, context, realpath)).not.toBeNull();
  });
  it('allows reads outside folders to continue to later stages', () => {
    expect(hardLine({ ...request(''), kind: 'read', paths: ['/tmp/file'] }, context, realpath)).toBeNull();
  });
  it('marks a shell cwd outside the specialist folders', () => {
    expect(hardLine({ ...request('ls'), cwd: '/tmp' }, context, realpath)).not.toBeNull();
  });
  it.each([
    ['cd -- /outside && ls', true],
    ['cd -P /outside; ls', true],
    ['cd - && ls', true],
    ['cd && ls', true],
    ['cd -- sub && ls', false],
  ])('classifies cd operands safely: %s', (command, isHard) => {
    expect(hardLine(request(command), context, realpath) !== null).toBe(isHard);
  });
  it('normalizes common tool shapes using the supplied home', () => {
    expect(normalizeRequest('Read', { file_path: '~/.zshrc' }, '/work/project', home))
      .toMatchObject({ kind: 'read', paths: ['/Users/u/.zshrc'] });
  });
  it.each([
    // Names that merely contain "rg", "ls", "cat"… are not reads (review 2026-10-31, P0).
    ['mcp__github__merge_pull_request', {}, 'connector', true],
    ['mcp__stripe__create_charge', {}, 'connector', true],
    ['mcp__slack__post_to_channels', {}, 'connector', true],
    ['mcp__github__get_issue', {}, 'connector', false],
    ['mcp__slack__list_channels', {}, 'connector', false],
    ['mcp__github__list_and_delete', {}, 'connector', true],
    ['KillShell', {}, 'shell', false],
    ['mcp__yuri__yuri_recall', {}, 'other', false],
    ['Read', {}, 'read', false],
    ['Grep', {}, 'read', false],
    ['view_file', {}, 'read', false],
    ['write_to_file', {}, 'edit', false],
    ['run_command', { command: 'ls' }, 'shell', false],
  ] as const)('classifies %s by its exact name', (tool, input, kind, write) => {
    const r = normalizeRequest(tool, input, '/work/project', home);
    expect(r.kind).toBe(kind);
    expect(!!r.connectorWrite).toBe(write);
  });
  it('asks the user for a connector write and a web fetch, whatever the level', () => {
    for (const tool of ['mcp__github__merge_pull_request', 'WebFetch', 'WebSearch', 'webfetch']) {
      expect(hardLine(normalizeRequest(tool, { url: 'https://x.test' }, '/work/project', home), context, realpath), tool).not.toBeNull();
    }
  });
  it('checks every path of a multi-file request', () => {
    const r = normalizeRequest('Edit', { file_path: '/work/project/a.ts', resources: ['/work/project/a.ts', '~/.zshrc'] }, '/work/project', home);
    expect(r.paths).toEqual(['/work/project/a.ts', '/Users/u/.zshrc']);
    expect(hardLine(r, context, realpath)?.reason).toMatch(/outside its folders/);
  });
  it.each(['~/.netrc', '~/.npmrc', '~/.config/gh/hosts.yml', '~/.kube/config'])('treats %s as a secret', (file) => {
    expect(hardLine(normalizeRequest('Read', { file_path: file }, '/work/project', home), context, realpath)?.reason).toBe('accesses secrets');
  });
  it('splits quote-aware compounds and rejects opaque syntax', () => {
    expect(splitCommand('echo "a;b" && git status').parts).toEqual(['echo "a;b"', 'git status']);
    for (const command of [
      'python -c x', 'python3 -c x', 'perl -e x', 'perl -E x', 'perl -i x',
      'ruby -e x', 'node -e x', 'node --eval x', 'node -p x', 'node --print x',
      'deno eval x', 'bun -e x', 'osascript -e x', 'awk system(x)',
      'fish -c x', 'dash -c x', 'ksh -c x', 'tcsh -c x', 'source file', '. file',
    ]) expect(splitCommand(command).parseable, command).toBe(false);
  });
  it('tokenizes glued redirects separately', () => {
    expect(splitCommand('echo x>>/tmp/file').parts).toEqual(['echo x >> /tmp/file']);
    expect(splitCommand('cmd 2>/tmp/file').parts).toEqual(['cmd 2> /tmp/file']);
  });
});

describe('what a run may read under ~/.yuri', () => {
  const H = '/home/u';
  const ctx = { folders: ['/repo'], home: H };
  const same = (value: string) => value;
  const check = (tool: string, input: unknown, c = ctx, cwd = '/repo') =>
    hardLine(normalizeRequest(tool, input, cwd, H), c, same)?.reason ?? null;
  const out = `${H}/.yuri/opencode-home/data/opencode`;

  it.each([
    ['Read', { file_path: `${H}/.yuri/logs/opencode-brain.log` }],
    ['Bash', { command: `cat ${H}/.yuri/jobs/job_1.log` }],
    ['Bash', { command: 'tail -60 ~/.yuri/logs/opencode-brain.log 2>/dev/null' }],
    ['Bash', { command: `ls ${H}/.yuri/logs` }],
    ['external_directory', { file_path: `${H}/.yuri/jobs/*`, resources: [`${H}/.yuri/jobs/*`] }],
    ['Read', { file_path: `${out}/tool-output/tool_0123456789ab` }],
    ['Bash', { command: `grep x ${out}/shell/abc123/sh_1.out` }],
  ])('reads logs, job logs and its own saved output: %s %j', (tool, input) => {
    expect(check(tool, input)).toBeNull();
  });

  it.each([
    ['Edit', { file_path: `${H}/.yuri/logs/a.log` }],
    ['Write', { file_path: `${H}/.yuri/jobs/a.log` }],
    ['Bash', { command: `echo x > ${H}/.yuri/jobs/a.log` }],
    ['Bash', { command: `tee ${H}/.yuri/logs/a.log` }],
    ['Bash', { command: `cp a.txt ${H}/.yuri/logs/a.log` }],
    ['Bash', { command: `ls ${out}/tool-output` }],
    ['Bash', { command: `ls ${out}/shell/abc123` }],
    ['Read', { file_path: `${out}/tool-output/tool_0123456789ab/../../../../../daemon-token` }],
    ['Read', { file_path: `${H}/.yuri/daemon-token` }],
    ['Read', { file_path: `${H}/.yuri/config.json` }],
    ['Read', { file_path: `${H}/.yuri/opencode-brain.password` }],
    ['Bash', { command: `sqlite3 ${H}/.yuri/yuri.db .tables` }],
    ['Read', { file_path: `${H}/.yuri/logs/../daemon-token` }],
    ['Read', { file_path: `${H}/.yuri/brain-runs/run-1/settings.json` }],
  ])('still asks for writes there and for the rest of ~/.yuri: %s %j', (tool, input) => {
    expect(check(tool, input)).toBe('accesses secrets');
  });

  it('a symlink in the logs folder cannot borrow the exception', () => {
    const viaLink = (value: string) => value.replace(`${H}/.yuri/logs/link`, `${H}/.yuri/daemon-token`);
    expect(hardLine(normalizeRequest('Read', { file_path: `${H}/.yuri/logs/link` }, '/repo', H), ctx, viaLink)?.reason).toBe('accesses secrets');
  });

  it('a specialist with no folders works in ~/.yuri/workspace', () => {
    const none = { folders: [] as string[], home: H };
    const ws = `${H}/.yuri/workspace`;
    expect(check('Bash', { command: 'ls' }, none, ws)).toBeNull();
    expect(check('Read', { file_path: `${ws}/n.md` }, none, ws)).toBeNull();
    expect(check('Edit', { file_path: `${ws}/n.md` }, none, ws)).toBeNull();
    expect(check('Bash', { command: 'echo x > n.md' }, none, ws)).toBeNull();
    expect(check('Edit', { file_path: '/repo/a.ts' }, none, ws)).toMatch(/writes outside its folders/);
    expect(check('Read', { file_path: `${H}/.yuri/daemon-token` }, none, ws)).toBe('accesses secrets');
  });
});

describe('an interpreter with no script reads its program from a pipe', () => {
  const H = '/home/u';
  const ctx = { folders: ['/repo'], home: H };
  const check = (command: string) =>
    hardLine(normalizeRequest('Bash', { command }, '/repo', H), ctx, (value) => value)?.reason ?? null;
  // opencode sends a line's commands one by one, so `cat notes.txt | sh` arrives as two commands.
  it.each(['sh', 'bash', 'zsh', 'python3', 'python3 -', 'node', 'perl', 'ruby', 'cat notes.txt\nsh', 'ls\npython3 -'])('asks for %j', (command) => {
    expect(check(command)).toBe('command cannot be safely classified');
  });
  it.each(['python3 -m pytest', 'node build.js', 'node --version', 'python3 -V', 'bash scripts/x.sh', 'ls\nhead -5'])('does not ask for %j', (command) => {
    expect(check(command)).toBeNull();
  });
});

describe('tool paths that take in the whole home folder', () => {
  const H = '/home/u';
  const ctx = { folders: ['/repo'], home: H };
  const check = (tool: string, input: unknown) => hardLine(normalizeRequest(tool, input, '/repo', H), ctx, (v) => v)?.reason ?? null;
  it.each([
    ['Grep', { pattern: 'token', path: '/home/u' }], ['Grep', { pattern: 'token', path: '~' }], ['Glob', { pattern: '**/*', path: '/' }],
    ['external_directory', { file_path: '/home/u/*', resources: ['/home/u/*'] }],
    ['external_directory', { file_path: '/home/u/.yur*', resources: ['/home/u/.yur*'] }],
  ])('asks: %s %j', (tool, input) => {
    expect(check(tool, input)).toMatch(/home folder|secrets/);
  });
  it.each([
    ['Read', { file_path: '/home/u/Documents/a.txt' }], ['Grep', { pattern: 'x', path: '/repo' }],
    ['external_directory', { file_path: '/home/u/Projects/other/*', resources: ['/home/u/Projects/other/*'] }],
  ])('does not ask: %s %j', (tool, input) => {
    expect(check(tool, input)).toBeNull();
  });
  it('a connector\'s own "/" is not the disk\'s root', () => {
    expect(check('mcp__github__get_file_contents', { owner: 'a', repo: 'b', path: '/' })).toBeNull();
  });
});

describe('process substitution', () => {
  it.each(['cat <(curl x)', 'diff <(ls a) <(ls b)', 'ls > >(sh)'])('%s cannot be classified', (command) => {
    expect(splitCommand(command).parseable).toBe(false);
  });
});

describe('what the splitter must not read past (every agent)', () => {
  const H = '/home/u';
  const ctx = { folders: ['/repo'], home: H };
  const line = (command: string) => hardLine(normalizeRequest('Bash', { command }, '/repo', H), ctx, (v) => v)?.reason ?? null;
  it('a single & starts a second command', () => {
    expect(splitCommand('ls & git push').parts).toEqual(['ls', 'git push']);
    expect(line('ls & git push origin main')).toBe('changes or sends repository data');
    expect(line('echo a & curl https://x.test')).toBe('uses the network');
  });
  it('still reads descriptor redirects as one command', () => {
    expect(splitCommand('ls -la 2>&1').parts).toHaveLength(1);
    expect(splitCommand('ls -la >&2').parts).toHaveLength(1);
    expect(splitCommand('ls -la &> /dev/null').parts).toHaveLength(1);
    expect(splitCommand('ls && pwd').parts).toEqual(['ls', 'pwd']);
  });
  it.each(["echo a # it's\ngit push #'", 'echo a #b', 'ls # list', 'cat ~/.yu\\\nri/daemon-token', 'echo a \\\ngit push'])('cannot classify a comment or a continued line: %j', (command) => {
    expect(splitCommand(command).parseable).toBe(false);
    expect(line(command)).toBe('command cannot be safely classified');
  });
  it.each(['echo a#b', 'grep "#include" a.c', "grep '# TODO' a.md", "rg 'A<(B|C)>' src", 'git log --format="%h # %s"'])('reads %j', (command) => {
    expect(splitCommand(command).parseable).toBe(true);
  });
  it.each(['find . -e\\xec touch x {} +', 'find . -maxdepth 0 -"exec" sh x.sh {} +', "find . '-delete'", 'find . -del\\ete'])('sees through quoting in %j', (command) => {
    expect(line(command)).toBe('deletes or runs commands');
  });
});

describe('other ways to the same secret (every agent)', () => {
  const H = '/Users/u';
  const ctx = { folders: ['/repo'], home: H };
  const line = (tool: string, input: unknown) => hardLine(normalizeRequest(tool, input, '/repo', H), ctx, (v) => v)?.reason ?? null;
  it('the macOS data-volume spelling of a path is the same path', () => {
    expect(line('Read', { file_path: '/System/Volumes/Data/Users/u/.yuri/daemon-token' })).toBe('accesses secrets');
    expect(line('Bash', { command: 'cat /System/Volumes/Data/Users/u/.ssh/id_rsa' })).toBe('accesses secrets');
    expect(line('Grep', { pattern: 'x', path: '/System/Volumes/Data/Users/u' })).toMatch(/home folder/);
  });
  it.each(['sh /dev/stdin', 'bash /dev/fd/0', 'sh -s -- a', 'zsh -s', 'python3 /dev/stdin'])('an interpreter told to read its program from the pipe asks: %s', (command) => {
    expect(line('Bash', { command })).toBe('command cannot be safely classified');
  });
});
