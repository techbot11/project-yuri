import { describe, expect, it, vi } from 'vitest';
import type { HostEvent } from './protocol';
import { PtyManager, REPLAY_MAX, type PtyLike, type PtySpawn } from './pty-manager';

function fakePty() {
  let onData: (d: string) => void = () => {};
  let onExit: (e: { exitCode: number }) => void = () => {};
  const pty: PtyLike & { emit(d: string): void; exit(code: number): void; written: string[]; signals: string[] } = {
    pid: 4242, written: [], signals: [],
    onData: (cb) => { onData = cb; },
    onExit: (cb) => { onExit = cb; },
    write: (d) => { pty.written.push(d); },
    resize: () => {},
    kill: (sig) => { pty.signals.push(sig ?? 'SIGHUP'); },
    emit: (d) => onData(d),
    exit: (code) => onExit({ exitCode: code }),
  };
  return pty;
}

function setup() {
  const pty = fakePty();
  const events: HostEvent[] = [];
  const groupSignals: string[] = [];
  const spawn: PtySpawn = vi.fn(() => pty);
  const mgr = new PtyManager({ spawn, emit: (e) => events.push(e), killGroup: (_pid, sig) => { groupSignals.push(sig); return true; } });
  mgr.start('s1', { file: '/bin/zsh', args: [], cwd: '/tmp', env: {}, cols: 80, rows: 24 });
  return { pty, events, mgr, groupSignals };
}

describe('PtyManager', () => {
  it('start then data is emitted as pty_data and kept for replay', () => {
    const { pty, events, mgr } = setup();
    pty.emit('hello');
    expect(events).toContainEqual({ event: 'pty_data', sessionId: 's1', data: 'hello' });
    expect(mgr.replay('s1')).toBe('hello');
  });

  it('replay buffer is capped at 1 MiB keeping the newest bytes', () => {
    const { pty, mgr } = setup();
    pty.emit('a'.repeat(REPLAY_MAX));
    pty.emit('tail');
    const r = mgr.replay('s1');
    expect(r.length).toBe(REPLAY_MAX);
    expect(r.endsWith('tail')).toBe(true);
  });

  it('stop sends SIGTERM then SIGKILL after 2 s if still alive', () => {
    vi.useFakeTimers();
    try {
      const { mgr, groupSignals } = setup();
      mgr.stop('s1');
      expect(groupSignals).toEqual(['SIGTERM']);
      vi.advanceTimersByTime(2_000);
      expect(groupSignals).toEqual(['SIGTERM', 'SIGKILL']);
    } finally { vi.useRealTimers(); }
  });

  it('exit emits pty_exit and removes the session from live()', () => {
    const { pty, events, mgr } = setup();
    expect(mgr.live()).toEqual(['s1']);
    pty.exit(0);
    expect(events).toContainEqual({ event: 'pty_exit', sessionId: 's1', code: 0 });
    expect(mgr.live()).toEqual([]);
  });

  it('submitPrompt erases a half-typed draft, sends the prompt with Enter, then restores the draft', async () => {
    vi.useFakeTimers();
    try {
      const { pty, mgr } = setup();
      mgr.input('s1', 'ab');
      pty.written.length = 0;
      const done = mgr.submitPrompt('s1', 'run tests');
      await vi.runAllTimersAsync();
      await done;
      expect(pty.written).toEqual(['\x7f\x7f', 'run tests', '\r', 'ab']);
    } finally { vi.useRealTimers(); }
  });
});

describe('PtyManager.deliverMessage', () => {
  function status() {
    const s = { working: false, awaitingInput: false, menu: false, events: 0, lastEventAt: 0, wake: [] as Array<() => void> };
    return {
      s,
      st: {
        snapshot: () => ({ working: s.working, awaitingInput: s.awaitingInput, tool: null, lastEventAt: s.lastEventAt }),
        atMenu: () => s.menu,
        waitForEvent: (_id: string, ms: number) => new Promise<void>((r) => { s.wake.push(r); setTimeout(r, ms); }),
      },
    };
  }
  const opts = { readyMs: 1_000, settleMs: 5, pollMs: 5, maxWaitMs: 200 };
  const typed = (pty: { written: string[] }) => pty.written.join('');

  it('deliver settled waits for the turn to end', async () => {
    const { pty, mgr } = setup();
    const { s, st } = status();
    s.working = true;
    const p = mgr.deliverMessage('s1', 'hello team', 'settled', st, opts);
    await new Promise((r) => setTimeout(r, 40));
    expect(typed(pty)).not.toContain('hello team');
    s.working = false;
    await p;
    expect(typed(pty)).toContain('hello team');
  });

  it('deliver never types into a permission menu', async () => {
    const { pty, mgr } = setup();
    const { s, st } = status();
    s.awaitingInput = true; s.menu = true;
    const p = mgr.deliverMessage('s1', '1 approve', 'settled', st, { ...opts, maxWaitMs: 30 });
    await new Promise((r) => setTimeout(r, 80));   // past maxWaitMs: still held while the menu is up
    expect(typed(pty)).not.toContain('1 approve');
    s.menu = false; s.awaitingInput = false;
    await p;
    expect(typed(pty)).toContain('1 approve');
  });

  it('deliver never answers Claude\'s folder-trust prompt; it waits while the prompt is on screen and says the session needs you', async () => {
    const { pty, mgr, events } = setup() as any;
    const { s, st } = status();
    pty.emit('\x1b[2mAccessing workspace:\x1b[0m /tmp/x\r\n Quick safety check: Is this a project you created or one you trust?\r\n ❯ 1. No, exit\r\n   2. Yes, I trust this folder\r\n Enter to confirm · Esc to cancel');
    const p = mgr.deliverMessage('s1', 'Start this task.', 'first', st, { ...opts, readyMs: 5 });
    await new Promise((r) => setTimeout(r, 60));
    expect(typed(pty)).not.toContain('Start this task.');
    expect(events.some((e: any) => e.event === 'status' && e.sessionId === 's1' && e.status.awaitingInput)).toBe(true);
    s.lastEventAt = 1;   // the user said yes in the terminal: Claude starts and its first hook event arrives
    await p;
    expect(typed(pty)).toContain('Start this task.');
  });

  it('deliver first waits for the first event', async () => {
    const { pty, mgr } = setup();
    const { s, st } = status();
    const p = mgr.deliverMessage('s1', 'start', 'first', st, opts);
    await new Promise((r) => setTimeout(r, 20));
    expect(typed(pty)).not.toContain('start');
    s.wake.forEach((w) => w());
    await p;
    expect(typed(pty)).toContain('start');
  });
});

