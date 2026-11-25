import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listPlans, readPlan } from './plans';
import { claudeUsage, limitsFromSdk, opencodeMessagesUsage } from './usage';

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-usage-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const line = (o: object) => JSON.stringify(o);
const msg = (id: string, req: string, model: string, ts: string, u: object) => line({ type: 'assistant', requestId: req, timestamp: ts, message: { id, model, usage: u } });

describe('usage', () => {
  it('sums tokens per model and day, once per message', async () => {
    const dir = path.join(home, '.claude', 'projects', '-code-app');
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.parse('2026-11-25T12:00:00Z');
    fs.writeFileSync(path.join(dir, 'a.jsonl'), [
      msg('m1', 'r1', 'claude-sonnet-4-5', '2026-11-24T10:00:00Z', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 1 }),
      msg('m1', 'r1', 'claude-sonnet-4-5', '2026-11-24T10:00:01Z', { input_tokens: 10, output_tokens: 5 }),   // the same message streamed twice
      msg('m2', 'r2', '<synthetic>', '2026-11-24T10:00:02Z', { input_tokens: 999 }),
      line({ type: 'user', message: { content: 'hi "usage"' } }),
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'b.jsonl'), msg('m3', 'r3', 'claude-haiku-4-5', '2026-11-25T09:00:00Z', { input_tokens: 1, output_tokens: 1 }));
    const u = await claudeUsage(home, now);
    expect(u.totals).toMatchObject({ totalTokens: 118, sessions: 2, inputTokens: 11 });
    expect(u.byModel.map((m) => [m.model, m.totalTokens])).toEqual([['claude-sonnet-4-5', 116], ['claude-haiku-4-5', 2]]);
    expect(u.daily).toEqual([{ date: '2026-11-24', totalTokens: 116 }, { date: '2026-11-25', totalTokens: 2 }]);
  });

  it('never prices a model', async () => {
    const u = await claudeUsage(home);
    expect(JSON.stringify(u)).not.toMatch(/cost/i);
  });

  it("opencode usage sums the service's own cost", () => {
    expect(opencodeMessagesUsage([
      { info: { role: 'assistant', cost: 0.01, tokens: { input: 10, output: 5, reasoning: 1, cache: { read: 4, write: 0 } } } },
      { info: { role: 'user' } },
      { role: 'assistant', cost: 0.02, tokens: { input: 1 } },
    ])).toEqual({ tokens: 21, costUsd: 0.03 });
    expect(opencodeMessagesUsage([{ role: 'assistant', tokens: { input: 3 } }])).toEqual({ tokens: 3, costUsd: null });
  });

  it('maps the SDK rate limits to gauges, or null', () => {
    expect(limitsFromSdk({ rate_limits_available: false })).toBeNull();
    const l = limitsFromSdk({ rate_limits_available: true, subscription_type: 'max', rate_limits: { five_hour: { utilization: 42.4, resets_at: null }, seven_day: { utilization: 130 } } })!;
    expect(l.windows.map((w) => [w.label, w.usedPercent])).toEqual([['Current session', 42], ['Current week (all models)', 100]]);
    expect(l.note).toBe('Max plan');
  });

  it('plans list and read refuse other names', async () => {
    const dir = path.join(home, '.claude', 'plans');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'fix-login.md'), '# Fix the login\n\nsteps');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    expect((await listPlans(home)).map((p) => [p.name, p.title])).toEqual([['fix-login.md', 'Fix the login']]);
    expect(await readPlan('fix-login.md', home)).toContain('steps');
    await expect(readPlan('../../.ssh/id_rsa.md', home)).rejects.toThrow();
    await expect(readPlan('notes.txt', home)).rejects.toThrow();
  });
});

describe('opencode plan limits', () => {
  it('maps the Go allowance and Console budgets to gauge rows', async () => {
    const { opencodeLimitsFrom } = await import('./usage');
    const reset = Date.UTC(2026, 10, 30, 12, 0);
    const r = opencodeLimitsFrom({ data: {
      workspace: { id: 'w1', name: 'Team', usageURL: 'https://example.test/usage' },
      go: { rolling: { percent: 12.6, limited: false, resetsAt: reset }, weekly: { percent: 140, limited: true, resetsAt: reset / 1000 }, monthly: { percent: 3, limited: false, resetsAt: reset } },
      budgets: [{ id: 'b', limit: 50, spent: 12.5, scope: 'each', per: 'set', coverage: 'all', models: [], vendors: [], picked: false, shared: true, resetsAt: reset }],
    } });
    expect(r!.note).toBe('Team workspace');
    expect(r!.windows.map((w) => [w.label, w.usedPercent, w.detail ?? null])).toEqual([
      ['Go · rolling', 13, null], ['Go · weekly', 100, 'Limited until it resets'], ['Go · monthly', 3, null],
      ['Monthly budget (shared)', 25, '$12.50 of $50.00'],
    ]);
    expect(r!.windows[0]!.resetsAt).toBeTruthy();
    expect(r!.windows[1]!.resetsAt).toBe(r!.windows[0]!.resetsAt);   // seconds and ms read the same
    expect(r!.usageURL).toBe('https://example.test/usage');
  });
  it('is null when opencode reports nothing usable', async () => {
    const { opencodeLimitsFrom } = await import('./usage');
    expect(opencodeLimitsFrom({ data: null })).toBeNull();
    expect(opencodeLimitsFrom(undefined)).toBeNull();
    expect(opencodeLimitsFrom({ data: { budgets: [] } })).toBeNull();
    // A Console workspace with no Go plan and no budgets (what a live service answered): shown, with no gauges.
    expect(opencodeLimitsFrom({ data: { workspace: { id: 'w', name: 'AS Workspace', usageURL: 'https://opencode.ai/console/w/activity' }, budgets: [] } }))
      .toEqual({ windows: [], note: 'AS Workspace workspace · no OpenCode Go plan or budgets', usageURL: 'https://opencode.ai/console/w/activity' });
    expect(opencodeLimitsFrom({ data: { workspace: { id: 'w', usageURL: 'javascript:alert(1)' }, go: { rolling: { percent: 5, limited: false, resetsAt: 0 } } } })!.usageURL).toBeNull();
  });
});
