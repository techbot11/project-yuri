// think / dispatch_subagent's optional `depth` and `effort`: passed to the router (think) or the
// job manager (dispatch), and the over-budget gate still runs before any brain is tried.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dispatch = vi.fn((agent: string, _task: string, cwd?: string, _opts?: unknown) => ({ id: 'job1', agent, cwd, logFile: '/x.log' }));
const consult = vi.fn(async (_task: string, _context?: string, _opts?: unknown) => 'an answer');
vi.mock('../job-manager', () => ({ jobManager: { dispatch: (...a: [string, string, string?, unknown?]) => dispatch(...a) } }));
vi.mock('../brain/brain-router', () => ({ brain: { consult: (...a: [string, string?, unknown?]) => consult(...a) } }));
vi.mock('../brain/recall', () => ({ embedText: async () => null, gatherContext: async () => '' }));
vi.mock('@yuri/memory-engine', async (orig) => {
  const real: any = await orig();
  return { ...real, persistentMemory: { addMemory: () => ({}) } };
});

const { ToolAgentImpl } = await import('./tool-agent');

const agent = new ToolAgentImpl();
const run = (name: string, args: Record<string, unknown>) => agent.getRegistry().get(name)!.handler(args as any, {} as any);
const HARD = 'Compare the three pricing plans in detail and recommend one';

beforeEach(() => {
  consult.mockClear();
  dispatch.mockClear();
  agent.setSpendGate(async () => null);
});

describe('depth and effort', () => {
  it('are optional enums on think and dispatch_subagent', () => {
    for (const name of ['think', 'dispatch_subagent']) {
      const params = agent.getRegistry().get(name)!.parameters;
      expect(params.depth).toMatchObject({ type: 'string', required: false, enum: ['quick', 'deep', 'max'] });
      expect(params.effort).toMatchObject({ type: 'string', required: false, enum: ['low', 'medium', 'high', 'max'] });
    }
  });

  // "quick: a lookup, a short fact check, a one-step answer" invited a think for things she can
  // simply say; the think tool itself is for hard work only.
  it('quick is never described as something she can answer herself', () => {
    const text = String(agent.getRegistry().get('think')!.parameters.depth.description);
    expect(text).not.toMatch(/one-step answer|short fact check/);
    expect(text).toMatch(/never .*answer yourself/i);
  });

  it('think passes a valid depth and effort to the router, and drops unknown ones', async () => {
    await run('think', { task: HARD, depth: 'max', effort: 'high' });
    expect(consult.mock.calls[0][2]).toEqual({ profile: 'readonly', depth: 'max', effort: 'high' });
    await run('think', { task: HARD, depth: 'huge', effort: 'xhigh' });
    expect(consult.mock.calls[1][2]).toEqual({ profile: 'readonly' });
  });

  it('dispatch_subagent passes them to the job', async () => {
    await run('dispatch_subagent', { agent: 'opencode', task: 'refactor the parser', depth: 'quick', effort: 'low' });
    expect(dispatch.mock.calls[0][3]).toMatchObject({ depth: 'quick', effort: 'low' });
  });

  it('the over-budget gate runs before any brain is tried (a max think included)', async () => {
    const gate = vi.fn(async () => 'Over today\'s budget.');
    agent.setSpendGate(gate);
    const r: any = await run('think', { task: HARD, depth: 'max', effort: 'max' });
    expect(r).toMatchObject({ success: false, error: 'Over today\'s budget.' });
    expect(gate).toHaveBeenCalledTimes(1);
    expect(consult).not.toHaveBeenCalled();
    const j: any = await run('dispatch_subagent', { agent: 'opencode', task: 'refactor the parser', depth: 'max' });
    expect(j.success).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
