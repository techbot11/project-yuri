import { describe, expect, it, vi } from 'vitest';
import { SpecialistJudge } from './judge';

const specialist: any = { id: 'sp1', name: 'Builder', goodAt: 'tests', permission: 'edits', folders: ['/repo'], agent: 'claude' };
const run = { runId: 'r1', specialistId: 'sp1', agent: 'claude' as const, task: 'Build', cwd: '/repo', recentLog: [] };
function setup(brain = vi.fn(async () => ({ text: '{"decision":"allow","reason":"safe"}', costUsd: 0.1 }))) {
  const rows: any[] = [];
  const store: any = { rules: () => [], record: (r: any) => { const row = { ...r, id: `d${rows.length}`, verdict: null }; rows.push(row); return row; } };
  const judge = new SpecialistJudge({ store, brain: { judge: brain }, specialists: { get: () => specialist } as any, home: '/home/u', realpath: (p) => p, readJson: () => ({}), shellJudgeable: () => true, broadcast: (r) => rows.push(r), now: () => Date.parse('2026-10-30T12:00:00Z') });
  return { judge, brain, rows };
}
describe('SpecialistJudge', () => {
  it('stage 2 is never called for a hard line', async () => {
    const s = setup(vi.fn(() => { throw new Error('must not call'); }));
    const result = await s.judge.decide(run, 'Bash', { command: 'git push origin main' });
    expect(result.reasonType).toBe('hard_line'); expect(s.brain).not.toHaveBeenCalled();
  });
  it('grant allows edits inside folders at edits level only', async () => {
    const s = setup();
    expect((await s.judge.decide(run, 'Write', { file_path: '/repo/a.ts' })).reasonType).toBe('grant');
  });
  it('daily cap sends to the user', async () => {
    const s = setup();
    for (let i = 0; i < 61; i++) await s.judge.decide({ ...run, runId: `r${i}` }, 'Unknown', { value: 'x' });
    expect(s.brain).toHaveBeenCalledTimes(60);
    expect(s.rows.filter((r) => r.reasonType === 'cap').length).toBeGreaterThan(0);
  });
  it('per-run cap', async () => {
    const s = setup();
    for (let i = 0; i < 21; i++) await s.judge.decide(run, 'Unknown', { value: `x${i}` });
    expect(s.brain).toHaveBeenCalledTimes(20);
    expect(s.rows.some((r) => r.reasonType === 'cap')).toBe(true);
  });
  it('brain timeout or garbage → user', async () => {
    const timeout = setup(vi.fn(async () => null));
    expect((await timeout.judge.decide(run, 'Unknown', { value: 'x' })).decision).toBe('user');
    const garbage = setup(vi.fn(async () => ({ text: 'not json', costUsd: null })));
    expect((await garbage.judge.decide(run, 'Unknown', { value: 'x' })).reasonType).toBe('brain_timeout');
  });
  it('says why Yuri could not judge, on the row and to the daemon, instead of dropping the reason', async () => {
    const noteFailure = vi.fn();
    const brain = vi.fn(async (_prompt: string, o: { onFail?: (detail: string) => void }) => { o.onFail?.('opencode: model is not available; Claude Code: not signed in'); return null; });
    const s = setup(brain as any);
    (s.judge as any).d.noteFailure = noteFailure;
    const result = await s.judge.decide(run, 'Unknown', { value: 'x' });
    expect(result).toMatchObject({ decision: 'user', reasonType: 'brain_timeout' });
    expect(result.reason).toBe('Yuri could not reach a judgment (opencode: model is not available; Claude Code: not signed in)');
    expect(noteFailure).toHaveBeenCalledWith('opencode: model is not available; Claude Code: not signed in');
  });
  it('brain allow is applied and recorded with cost', async () => {
    const s = setup();
    const result = await s.judge.decide(run, 'Unknown', { value: 'x' });
    expect(result.decision).toBe('allow');
    expect(s.rows[0]).toMatchObject({ decision: 'allow', reasonType: 'brain', costUsd: 0.1, specialistId: 'sp1' });
  });
  it('shell on opencode goes to the user even if a rule allows it', async () => {
    const s = setup();
    (s.judge as any).d.shellJudgeable = () => false;
    (s.judge as any).d.store.rules = () => [{ id: 'u', kind: 'shell', pattern: 'git status', decision: 'allow', source: 'user_verdict', createdAt: 1 }];
    const result = await s.judge.decide({ ...run, agent: 'opencode' }, 'Bash', { command: 'git status' });
    expect(result).toMatchObject({ decision: 'user', reasonType: 'hard_line' });
    expect(s.brain).not.toHaveBeenCalled();
  });
  it('verdict rule beats default', async () => {
    const s = setup();
    (s.judge as any).d.store.rules = () => [{ id: 'u', kind: 'shell', pattern: 'git status', decision: 'deny', source: 'user_verdict', createdAt: 1 }];
    expect((await s.judge.decide(run, 'Bash', { command: 'git status' })).decision).toBe('deny');
  });
  it('headless user outcome is recorded as headless', async () => {
    const s = setup(vi.fn(async () => null));
    const result = await s.judge.decide({ ...run, headless: true }, 'Unknown', { value: 'x' });
    expect(result).toMatchObject({ decision: 'user', reasonType: 'headless' });
    expect(s.rows[0]).toMatchObject({ reasonType: 'headless', decision: 'user' });
  });
  it('headless hard lines retain their hard-line reason', async () => {
    const s = setup();
    const result = await s.judge.decide({ ...run, headless: true }, 'Bash', { command: 'git push origin main' });
    expect(result.reasonType).toBe('hard_line');
  });
});

describe('auto mode on an agent with no sandbox', () => {
  const oc = { ...run, agent: 'opencode' as const, shellJudgeable: false };
  const auto = (over: Record<string, unknown> = {}, brain?: Parameters<typeof setup>[0]) => {
    const s = setup(brain);
    (s.judge as any).d.specialists = { get: () => ({ ...specialist, autoMode: true, ...over }) };
    (s.judge as any).d.shellJudgeable = () => false;
    return s;
  };
  const never = () => vi.fn(() => { throw new Error('must not call'); }) as any;

  it('runs a safe command by rule, without the model', async () => {
    const s = auto({}, never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'git status' })).toMatchObject({ decision: 'allow', reasonType: 'rule' });
    expect(await s.judge.decide(oc, 'Bash', { command: 'ls -la 2>&1\nhead -5' })).toMatchObject({ decision: 'allow', reasonType: 'rule' });
  });
  it('sends an unlisted command to the model, saying there is no sandbox', async () => {
    const s = auto();
    expect(await s.judge.decide(oc, 'Bash', { command: 'sqlite3 a.db .tables' })).toMatchObject({ decision: 'allow', reasonType: 'brain' });
    expect(s.brain).toHaveBeenCalledTimes(1);
    expect((s.brain.mock.calls[0] as unknown[])[0]).toContain('WITHOUT a sandbox');
  });
  it('asks for a read-only specialist\'s unlisted command instead of asking the model', async () => {
    const s = auto({ permission: 'readonly' }, never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'touch x' })).toMatchObject({ decision: 'user', reasonType: 'rule' });
    expect(await s.judge.decide(oc, 'Bash', { command: 'ls -la' })).toMatchObject({ decision: 'allow', reasonType: 'rule' });
  });
  it('keeps every hard line', async () => {
    const s = auto({}, never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'git push origin main' })).toMatchObject({ decision: 'user', reasonType: 'hard_line' });
    expect(await s.judge.decide(oc, 'Agent', { prompt: 'x' })).toMatchObject({ decision: 'user', reasonType: 'hard_line' });
    expect(await s.judge.decide(oc, 'Bash', { command: 'cat notes.txt\nsh' })).toMatchObject({ decision: 'user', reasonType: 'hard_line' });
  });
  it('asks when a safe command could read the home folder or uses a word it cannot read ahead', async () => {
    const s = auto({}, never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'grep -r token ~' })).toMatchObject({ decision: 'user', reasonType: 'hard_line' });
    expect(await s.judge.decide(oc, 'Bash', { command: 'cat $X' })).toMatchObject({ decision: 'user', reasonType: 'hard_line' });
  });
  it('never lets a writing or program-starting form of a safe command through by rule', async () => {
    const s = auto({ permission: 'readonly' }, never());
    for (const command of [
      'rg "--pre" /repo/x.sh foo .', 'rg --hostname-bin /repo/x.sh --hyperlink-format default foo .', 'sort "-o" out a', 'sort --outp=out a',
      'sort --compress-prog=/repo/x.sh a', "find . '-delete'", 'uniq - out', 'tree -oa out', 'git diff --outpu=x', 'git log "--output=x" -1',
      'echo hi > notes.md', 'file --comp -m magic', 'date --se 2027-01-01',
    ]) {
      expect((await s.judge.decide(oc, 'Bash', { command })).decision, command).toBe('user');
    }
  });
  it('sends a project script to the model: with no sandbox it is never free', async () => {
    const s = auto();
    (s.judge as any).d.readJson = () => ({ scripts: { test: 'vitest run' } });
    expect(await s.judge.decide(oc, 'Bash', { command: 'pnpm test' })).toMatchObject({ decision: 'allow', reasonType: 'brain' });
    expect(await s.judge.decide(oc, 'Bash', { command: 'pnpm run test' })).toMatchObject({ reasonType: 'brain' });
  });
  it('still honours the user\'s own allow rule for a script', async () => {
    const s = auto({}, never());
    (s.judge as any).d.store.rules = () => [{ id: 'u', kind: 'shell', pattern: 'pnpm test', decision: 'allow', source: 'user_verdict', createdAt: 1 }];
    expect(await s.judge.decide(oc, 'Bash', { command: 'pnpm test' })).toMatchObject({ decision: 'allow', reasonType: 'verdict_rule' });
  });
  it('asks when it was not given the whole command', async () => {
    const s = auto({}, never());
    expect(await s.judge.decide({ ...oc, partial: true }, 'Bash', { command: 'ls -la' })).toMatchObject({ decision: 'user', reasonType: 'hard_line', reason: 'commands ask you on this agent' });
  });
  it('lets a move into a subfolder through on its own', async () => {
    const s = auto({}, never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'cd apps' })).toMatchObject({ decision: 'allow', reasonType: 'rule' });
  });
  it('asks for every command while auto mode is off', async () => {
    const s = auto({ autoMode: false }, never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'ls -la' })).toMatchObject({ decision: 'user', reasonType: 'hard_line', reason: 'commands ask you on this agent' });
  });
  it('leaves a sandboxed run as it was: the model judges, with no sandbox note, and variables are fine', async () => {
    const s = setup();
    (s.judge as any).d.specialists = { get: () => ({ ...specialist, permission: 'readonly', autoMode: false }) };
    expect(await s.judge.decide({ ...run, shellJudgeable: true }, 'Bash', { command: 'touch "$f"' })).toMatchObject({ decision: 'allow', reasonType: 'brain' });
    expect((s.brain.mock.calls[0] as unknown[])[0]).not.toContain('WITHOUT a sandbox');
  });
});

describe('what the user always allowed from a card', () => {
  const oc = { ...run, agent: 'opencode' as const, shellJudgeable: false };
  const grantRow = (pattern: string, over: Record<string, unknown> = {}) => ({ id: 'g', kind: 'shell', pattern, decision: 'allow', source: 'card_always', createdAt: 1, specialistId: 'sp1', ...over });
  const withRules = (rules: unknown[], brain?: Parameters<typeof setup>[0]) => {
    const s = setup(brain);
    (s.judge as any).d.shellJudgeable = () => false;
    (s.judge as any).d.store.rules = () => rules;
    return s;
  };
  const never = () => vi.fn(() => { throw new Error('must not call'); }) as any;

  it('runs that exact command with no card, a dangerous one included, auto mode on or off', async () => {
    const s = withRules([grantRow('git push origin main')], never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'git push origin main' })).toMatchObject({ decision: 'allow', reasonType: 'verdict_rule' });
    expect(await s.judge.decide({ ...run, shellJudgeable: true }, 'Bash', { command: ' git push origin main ' })).toMatchObject({ decision: 'allow', reasonType: 'verdict_rule' });
  });
  it('covers nothing but that exact command, that specialist, and a command it was given whole', async () => {
    const s = withRules([grantRow('git push origin main')], never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'git push origin main --force' })).toMatchObject({ decision: 'user', reasonType: 'hard_line' });
    expect(await s.judge.decide(oc, 'Bash', { command: 'git push origin main; rm -rf x' })).toMatchObject({ decision: 'user' });
    expect(await s.judge.decide({ ...oc, partial: true }, 'Bash', { command: 'git push origin main' })).toMatchObject({ decision: 'user', reasonType: 'hard_line' });
    const other = withRules([grantRow('git push origin main', { specialistId: 'sp2' })], never());
    expect(await other.judge.decide(oc, 'Bash', { command: 'git push origin main' })).toMatchObject({ decision: 'user' });
  });
  it('is not a prefix rule: a longer command still goes to judgment', async () => {
    const s = withRules([grantRow('sqlite3 a.db')]);
    expect(await s.judge.decide({ ...run, shellJudgeable: true }, 'Bash', { command: 'sqlite3 a.db .tables' })).toMatchObject({ reasonType: 'brain' });
  });
  it('tells the card what Always would allow, except for a sub-agent or a command it was not given whole', async () => {
    const s = withRules([], never());
    expect(await s.judge.decide(oc, 'Bash', { command: 'git push origin main' })).toMatchObject({ decision: 'user', grant: { kind: 'shell', pattern: 'git push origin main' } });
    expect(await s.judge.decide(oc, 'WebFetch', { url: 'https://x.test' })).toMatchObject({ decision: 'user', grant: { kind: 'other', pattern: 'WebFetch' } });
    expect((await s.judge.decide(oc, 'Agent', { prompt: 'x' })).grant).toBeUndefined();
    expect((await s.judge.decide({ ...oc, partial: true }, 'Bash', { command: 'ls' })).grant).toBeUndefined();
    const allowed = withRules([grantRow('ls')], never());
    expect((await allowed.judge.decide(oc, 'Bash', { command: 'ls' })).grant).toBeUndefined();
  });
});
