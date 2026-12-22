import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalBurst, approvalGroupKey, burstNotification, burstSpeech, type BurstFlush } from './approval-burst';
// The renderer's copy (apps/desktop-ui/src/renderer/lib/approval-groups.ts) is asserted against the same table.
import { APPROVAL_KEY_CASES } from '../../desktop-ui/src/renderer/lib/approval-group-keys.fixture';

describe('approvalGroupKey (same rule as the renderer lib/approval-groups.ts)', () => {
  it.each(APPROVAL_KEY_CASES)('$name', ({ req, key }) => {
    expect(approvalGroupKey(req)).toBe(key);
  });
});

describe('ApprovalBurst', () => {
  let flushed: BurstFlush[];
  let pending: Set<string>;
  let burst: ApprovalBurst;
  beforeEach(() => {
    vi.useFakeTimers();
    flushed = [];
    pending = new Set();
    burst = new ApprovalBurst({ windowMs: 3000, isPending: (id) => pending.has(id), flush: (b) => flushed.push(b) });
  });
  afterEach(() => { burst.stop(); vi.useRealTimers(); });

  const add = (id: string, key: string, over: { speak?: boolean } = {}) => {
    pending.add(id);
    burst.add({ id, key, who: 'Claude Code', action: 'wants to run a command', target: `cmd ${id}`, ...over });
  };

  it('collects a burst from one group into ONE flush', () => {
    add('a', 'k'); add('b', 'k');
    vi.advanceTimersByTime(1000);
    add('c', 'k');
    expect(flushed).toEqual([]);
    vi.advanceTimersByTime(2000);
    expect(flushed).toHaveLength(1);
    expect(flushed[0].items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps groups apart', () => {
    add('a', 'k1'); add('b', 'k2');
    vi.advanceTimersByTime(3000);
    expect(flushed.map((f) => f.key).sort()).toEqual(['k1', 'k2']);
  });

  it('does not hold the first notification past the window even if requests keep coming', () => {
    add('a', 'k');
    vi.advanceTimersByTime(2900);
    add('b', 'k');
    vi.advanceTimersByTime(100);
    expect(flushed).toHaveLength(1);
    // A later request starts a new burst.
    add('c', 'k');
    vi.advanceTimersByTime(3000);
    expect(flushed.map((f) => f.items.map((i) => i.id))).toEqual([['a', 'b'], ['c']]);
  });

  it('leaves out requests answered before the window closed, and skips an empty burst', () => {
    add('a', 'k'); add('b', 'k');
    pending.delete('a');
    vi.advanceTimersByTime(3000);
    expect(flushed[0].items.map((i) => i.id)).toEqual(['b']);
    add('c', 'k');
    pending.delete('c');
    vi.advanceTimersByTime(3000);
    expect(flushed).toHaveLength(1);
  });

  it('counts a request added twice once', () => {
    add('a', 'k'); add('a', 'k'); add('b', 'k');
    vi.advanceTimersByTime(3000);
    expect(flushed[0].items.map((i) => i.id)).toEqual(['a', 'b']);
  });

  it('stop() drops what is waiting', () => {
    add('a', 'k');
    burst.stop();
    vi.advanceTimersByTime(3000);
    expect(flushed).toEqual([]);
  });
});

describe('burst texts', () => {
  const item = (id: string, speak = false) => ({ id, key: 'k', who: 'Claude Code', action: 'wants to run a command', target: `cmd ${id}`, speak });

  it('a single request reads as before', () => {
    expect(burstNotification({ key: 'k', who: 'Claude Code', items: [item('a')] }))
      .toEqual({ title: 'Yuri — approval needed', body: 'Claude Code wants to run a command' });
  });

  it('several read as one count', () => {
    expect(burstNotification({ key: 'k', who: 'Claude Code', items: [item('a'), item('b'), item('c')] }))
      .toEqual({ title: 'Yuri — approvals needed', body: 'Claude Code needs 3 approvals' });
  });

  it('speaks only when a request in the burst asked to be spoken, once for all of them', () => {
    expect(burstSpeech({ key: 'k', who: 'Claude Code', items: [item('a'), item('b')] })).toBeNull();
    const one = burstSpeech({ key: 'k', who: 'Claude Code', items: [item('a', true)] })!;
    expect(one).toContain('it wants to run a command (cmd a)');
    expect(one).toContain('ONE short sentence');
    const many = burstSpeech({ key: 'k', who: 'Claude Code', items: [item('a', true), item('b')] })!;
    expect(many).toContain('2 requests');
    expect(many).toContain('ONE short sentence');
  });

  it("tells her the owner may answer by voice only when every request of the burst can be", () => {
    const voiced = (id: string) => ({ ...item(id, true), voice: true });
    const one = burstSpeech({ key: 'k', who: 'opencode job ab12', items: [voiced('a')] })!;
    expect(one).toContain('say approve or deny');
    expect(one).toContain('answer_approval only after the user says so');
    expect(one).not.toContain('Do not answer it yourself.');
    const many = burstSpeech({ key: 'k', who: 'opencode job ab12', items: [voiced('a'), voiced('b')] })!;
    expect(many).toContain('2 requests');
    expect(many).toContain('one at a time');
    const mixed = burstSpeech({ key: 'k', who: 'opencode job ab12', items: [voiced('a'), item('b', true)] })!;
    expect(mixed).toContain('on screen');
    expect(mixed).toContain('Do not answer it yourself.');
  });
});
