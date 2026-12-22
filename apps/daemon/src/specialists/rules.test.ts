import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES, defaultRuleKey, defaultRulesFor, folderGrant, guidanceFor, matchRule, projectScriptRules, rulesFor } from './rules';
import type { JudgeRequest } from './hard-lines';

const base: JudgeRequest = {
  kind: 'shell', tool: 'Bash', target: 'git status -s', command: 'git status -s', paths: [], cwd: '/work',
};
const rule = (overrides: Partial<Parameters<typeof matchRule>[1][number]> = {}) => ({
  id: 'x', kind: 'shell' as const, pattern: 'git status', decision: 'allow' as const,
  source: 'default' as const, createdAt: 0, ...overrides,
});

describe('specialist rules', () => {
  it('ships allow and deny defaults', () => {
    expect(matchRule(base, DEFAULT_RULES)?.decision).toBe('allow');
    expect(matchRule({ ...base, kind: 'edit', target: '/work/node_modules/x', paths: ['/work/node_modules/x'] }, DEFAULT_RULES)?.decision).toBe('deny');
    expect(matchRule({ ...base, kind: 'read', target: '/tmp/x', paths: ['/tmp/x'] }, DEFAULT_RULES)?.decision).toBe('allow');
  });
  it('matches shell token prefixes without partial-token matches', () => {
    expect(matchRule(base, [rule()])).not.toBeNull();
    expect(matchRule({ ...base, command: 'git statusx', target: 'git statusx' }, [rule()])).toBeNull();
  });
  it('requires an allow rule for every compound part', () => {
    expect(matchRule({ ...base, command: 'git status; python evil.py' }, [rule()])).toBeNull();
    expect(matchRule({ ...base, command: 'git status && git diff' }, [
      rule(), rule({ id: 'diff', pattern: 'git diff' }),
    ])).not.toBeNull();
  });
  it('lets a deny on any compound part deny the request', () => {
    expect(matchRule({ ...base, command: 'git status; git push' }, [
      rule(), rule({ id: 'push', pattern: 'git push', decision: 'deny', source: 'user_verdict' }),
    ])?.decision).toBe('deny');
  });
  it('does not match find action commands with shipped or user allow rules', () => {
    const findAllow = rule({ pattern: 'find' });
    expect(matchRule({ ...base, command: 'find . -delete' }, DEFAULT_RULES)).toBeNull();
    expect(matchRule({ ...base, command: 'find . -exec rm {} \\' }, [findAllow])).toBeNull();
  });
  it.each([
    // Shipped read-only commands in forms that write, delete or run something (review 2026-10-31, P0).
    'rg --pre rm x .', 'rg --pre=rm x', 'grep -r x . > src/a.ts', 'cat a >> b', 'ls 2> log.txt',
    'git log --output=out.txt', 'git diff --ext-diff', 'find . -fprint f', 'find . -fprintf f %p',
    'git branch --delete --force main', 'git branch -D main', 'git branch -m a b', 'git branch new-branch',
  ])('never lets an allow rule cover %s', (command) => {
    expect(matchRule({ ...base, command, target: command }, DEFAULT_RULES)).toBeNull();
    const userAllow = rule({ pattern: command.split(' ')[0]!, source: 'user_verdict' });
    expect(matchRule({ ...base, command, target: command }, [userAllow])).toBeNull();
  });
  it.each(['rg foo src', 'grep -rn x . 2>/dev/null', 'git branch -a', 'git branch --show-current', 'git log --oneline -5', 'find . -name "*.ts"'])(
    'still allows the read-only form %s', (command) => {
      expect(matchRule({ ...base, command, target: command }, DEFAULT_RULES)?.decision).toBe('allow');
    },
  );
  it('gives a read-only specialist no free project scripts', () => {
    const ro = defaultRulesFor('readonly');
    expect(matchRule({ ...base, command: 'pnpm test', target: 'pnpm test' }, ro as any)).toBeNull();
    expect(matchRule({ ...base, command: 'pnpm test', target: 'pnpm test' }, defaultRulesFor('edits') as any)?.decision).toBe('allow');
    expect(matchRule(base, ro as any)?.decision).toBe('allow');
  });
  it('matches tool rules by tool name, exactly or by a trailing * prefix', () => {
    const req = { ...base, kind: 'connector' as const, tool: 'mcp__github__get_issue', target: '/x', paths: ['/x'], command: undefined };
    expect(matchRule(req, [rule({ kind: 'connector', pattern: 'mcp__github__get_issue', source: 'user_edit' })])?.decision).toBe('allow');
    expect(matchRule(req, [rule({ kind: 'connector', pattern: 'mcp__github__*', decision: 'deny', source: 'user_edit' })])?.decision).toBe('deny');
    expect(matchRule(req, [rule({ kind: 'connector', pattern: 'mcp__github__get', source: 'user_edit' })])).toBeNull();
  });
  it('keeps what the user always allowed from a card out of rule matching (it is an exact grant, not a prefix)', () => {
    const rules = [rule({ id: 'a' }), rule({ id: 'g', pattern: 'sqlite3 a.db', source: 'card_always' as any })];
    expect(rulesFor(rules.map((r) => ({ ...r, specialistId: null })), 'sp1').map((r) => r.id)).toEqual(['a']);
  });
  it('scopes rules to every specialist or one, and keeps guidance out of matching', () => {
    const all = rule({ id: 'all', pattern: 'pnpm e2e' });
    const mine = rule({ id: 'mine', pattern: 'pnpm e2e', specialistId: 'sp_a' } as any);
    const theirs = rule({ id: 'theirs', pattern: 'pnpm e2e', specialistId: 'sp_b' } as any);
    const note = { ...rule({ id: 'note' }), kind: 'guidance' as const, pattern: 'Never touch payments' };
    expect(rulesFor([all, mine, theirs, note] as any, 'sp_a').map((r: any) => r.id)).toEqual(['all', 'mine']);
    expect(guidanceFor([all, note, { ...note, id: 'n2', pattern: 'Only for b', specialistId: 'sp_b' }] as any, 'sp_a')).toEqual(['Never touch payments']);
  });
  it('prefers user verdicts and deny wins at equal source', () => {
    const rules = [...DEFAULT_RULES, rule({ id: 'verdict', decision: 'deny', source: 'user_verdict', createdAt: 1 })];
    expect(matchRule(base, rules)?.source).toBe('user_verdict');
  });
  it('uses absolute directory prefixes for user path rules', () => {
    const userPath = rule({ kind: 'edit', pattern: '/work/node_modules', decision: 'deny' });
    expect(matchRule({ ...base, kind: 'edit', target: '/other/work/node_modules/a', paths: ['/other/work/node_modules/a'] }, [userPath])).toBeNull();
  });
  it('derives only approved project scripts', () => {
    expect(projectScriptRules('/work', () => ({ scripts: { test: 'vitest', deploy: 'ship', check: 'tsc' } })).map((row) => row.pattern)).toContain('npm run test');
  });
  it('folder grants require edits level and every real path inside folders', () => {
    const request: JudgeRequest = { ...base, kind: 'edit', paths: ['/work/a'] };
    const realpath = (value: string) => value.replace('/work/link', '/outside');
    expect(folderGrant(request, { permission: 'edits', folders: ['/work'] }, realpath)).toBe(true);
    expect(folderGrant({ ...request, paths: ['/work/link/a'] }, { permission: 'edits', folders: ['/work'] }, realpath)).toBe(false);
    expect(folderGrant(request, { permission: 'ask', folders: ['/work'] }, realpath)).toBe(false);
    expect(folderGrant({ ...request, paths: ['/work/a', '/tmp/b'] }, { permission: 'edits', folders: ['/work'] }, realpath)).toBe(false);
  });
});

describe('switching shipped defaults off', () => {
  it('drops exactly the switched-off defaults', () => {
    const off = new Set([defaultRuleKey({ kind: 'shell', pattern: 'git log' })]);
    expect(defaultRulesFor('edits', off).some((r) => r.pattern === 'git log')).toBe(false);
    expect(defaultRulesFor('edits', off).some((r) => r.pattern === 'git status')).toBe(true);
    expect(defaultRulesFor('edits').some((r) => r.pattern === 'git log')).toBe(true);
  });
});

describe('the read-only command list', () => {
  const shell = (command: string): JudgeRequest => ({ ...base, command, target: command });
  const rules = defaultRulesFor('readonly').map((r, i) => ({ ...r, id: `d${i}`, source: 'default' as const, createdAt: 0 }));
  it.each([
    'echo hi', 'pwd', 'head -5 a.txt', 'tail -n 3 a.txt', 'wc -l a.txt', 'sort a.txt', 'uniq -c', 'cut -d: -f1 a.txt',
    'which node', 'file a.bin', 'stat a.txt', 'du -sh .', 'tree -L 2', 'date +%s', 'date -u', 'basename a/b', 'dirname a/b',
    'realpath a', 'diff a b', 'git rev-parse HEAD', 'git ls-files', 'git blame a.ts', 'git describe --tags',
    'ls -la 2>&1', 'git status 2>/dev/null', 'ls -la 2>&1 | head -5', 'echo "---" ; git status --short | head -50',
  ])('allows %s', (command) => {
    expect(matchRule(shell(command), rules)?.decision).toBe('allow');
  });
  it.each([
    'sort -o out a.txt', 'sort --output=out a', 'sort --compress-program=sh a', 'uniq a out', 'tree -o out',
    'file -C -m magic', 'date -s 2027-01-01', 'date 010112002027', 'echo hi > a.txt', 'ls 2> err.txt',
    'env', 'printenv', 'jq . a.json', 'ps aux', 'sed -n 1p a', "awk '{print}' a", 'git grep x', 'ls | sqlite3 a.db',
    // Quoted, escaped or abbreviated spellings of the same flags (a sandboxed run's rules see the raw words).
    'sort "-o" out a', 'sort --outp=out a', 'sort --compress-prog=sh a', 'uniq - out', 'tree -oa out', 'rg "--pre" x.sh foo .',
    'rg --pr\\e x.sh foo .', 'rg --hostname-bin x.sh foo .', 'find . -e\\xec touch x {} +', 'find . -del\\ete', 'git diff "--output=x"',
    'git log --outpu=x -1', 'git diff --ext', 'file --comp -m magic', 'date --se 2027',
    // Prints the contents of whatever files a list names: a way to a file outside the folders without naming it.
    'sort --files0-from=list', 'sort --files0=list',
  ])('leaves %s to judgment', (command) => {
    expect(matchRule(shell(command), rules)).toBeNull();
  });
});
