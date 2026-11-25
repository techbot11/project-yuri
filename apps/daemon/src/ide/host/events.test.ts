import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventsTail, StatusProjection, parseEventLine, type IdeAgentEvent } from './events';

const BRIDGE = path.resolve(__dirname, '../../../resources/yuri-ide-events/scripts/bridge.cjs');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync('/tmp/yide-'); dirs.push(d); return d; };
const until = async (fn: () => boolean) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); };

function runBridge(env: Record<string, string>, payload: object): void {
  execFileSync(process.execPath, [BRIDGE], { input: JSON.stringify(payload), env: { PATH: process.env.PATH ?? '', ...env } });
}

describe('yuri-ide-events bridge', () => {
  it('bridge appends one JSON line with event, sid, ts and tool for PreToolUse', () => {
    const out = path.join(tmp(), 'events.jsonl');
    runBridge({ YURI_IDE_SESSION_ID: 's1', YURI_IDE_EVENTS_PATH: out }, { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 't1', session_id: 'c1' });
    const lines = fs.readFileSync(out, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: 'PreToolUse', sid: 's1', tool: 'Edit', tid: 't1', cid: 'c1' });
  });

  it('bridge does nothing without YURI_IDE_SESSION_ID', () => {
    const out = path.join(tmp(), 'events.jsonl');
    runBridge({ YURI_IDE_EVENTS_PATH: out }, { hook_event_name: 'Stop' });
    expect(fs.existsSync(out)).toBe(false);
  });
});

describe('EventsTail', () => {
  it('tail delivers events appended after start, across split writes', async () => {
    const file = path.join(tmp(), 'e.jsonl');
    fs.writeFileSync(file, JSON.stringify({ event: 'Stop', sid: 'old', ts: 1 }) + '\n');
    const got: IdeAgentEvent[] = [];
    const tail = new EventsTail({ path: file, onEvent: (e) => got.push(e) });
    tail.start();
    const line = JSON.stringify({ event: 'UserPromptSubmit', sid: 's1', ts: 2 }) + '\n';
    fs.appendFileSync(file, line.slice(0, 10));
    fs.appendFileSync(file, line.slice(10));
    await until(() => got.length > 0);
    tail.stop();
    expect(got.map((e) => [e.sessionId, e.event])).toEqual([['s1', 'UserPromptSubmit']]);
  });

  it('tail restarts from 0 when the file shrinks', async () => {
    const file = path.join(tmp(), 'e.jsonl');
    fs.writeFileSync(file, 'x'.repeat(200) + '\n');
    const got: IdeAgentEvent[] = [];
    const tail = new EventsTail({ path: file, onEvent: (e) => got.push(e) });
    tail.start();
    fs.writeFileSync(file, JSON.stringify({ event: 'Stop', sid: 's2', ts: 3 }) + '\n');
    await until(() => got.length > 0);
    tail.stop();
    expect(got[0]).toMatchObject({ sessionId: 's2', event: 'Stop' });
  });
});

describe('StatusProjection', () => {
  const ev = (event: string, extra: Partial<IdeAgentEvent> = {}): IdeAgentEvent => ({ sessionId: 's1', event, ts: 10, ...extra });

  it('status: UserPromptSubmit → working; Notification permission_prompt → awaitingInput; Stop → idle', () => {
    const p = new StatusProjection();
    expect(p.apply(ev('UserPromptSubmit'))).toMatchObject({ working: true, awaitingInput: false });
    expect(p.apply(ev('Notification', { notificationType: 'permission_prompt' }))).toMatchObject({ awaitingInput: true });
    expect(p.apply(ev('Stop'))).toMatchObject({ working: false, awaitingInput: false, tool: null });
  });

  it('status: PostToolUse clears tool only for the matching toolUseId', () => {
    const p = new StatusProjection();
    p.apply(ev('PreToolUse', { toolName: 'Bash', toolUseId: 'a' }));
    p.apply(ev('PostToolUse', { toolUseId: 'b' }));
    expect(p.snapshot('s1').tool).toBe('Bash');
    p.apply(ev('PostToolUse', { toolUseId: 'a' }));
    expect(p.snapshot('s1').tool).toBeNull();
  });

  it('parseEventLine rejects unknown event names and lines without a session', () => {
    expect(parseEventLine('{"event":"Bogus","sid":"s","ts":1}')).toBeNull();
    expect(parseEventLine('{"event":"Stop","ts":1}')).toBeNull();
    expect(parseEventLine('{"event":"Stop","sid":"s","ts":1,"cid":"c"}')).toMatchObject({ sessionId: 's', resumeId: 'c' });
  });
});

describe('StatusProjection waiters and menus', () => {
  const ev = (event: string, extra: Partial<IdeAgentEvent> = {}): IdeAgentEvent => ({ sessionId: 's1', event, ts: Date.now(), ...extra });

  it('waitForEvent resolves on the next event', async () => {
    const st = new StatusProjection();
    let done = false;
    const p = st.waitForEvent('s1', 5_000).then(() => { done = true; });
    st.apply(ev('SessionStart', { sessionId: 'other' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    st.apply(ev('SessionStart'));
    await p;
    expect(done).toBe(true);
  });

  it('waitForEvent resolves on timeout', async () => {
    const st = new StatusProjection();
    const t0 = Date.now();
    await st.waitForEvent('s1', 30);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
  });

  it('a permission prompt is a menu until the next event', () => {
    const st = new StatusProjection();
    st.apply(ev('Notification', { notificationType: 'permission_prompt' }));
    expect(st.atMenu('s1')).toBe(true);
    st.apply(ev('PostToolUse'));
    expect(st.atMenu('s1')).toBe(false);
    st.apply(ev('StopFailure'));
    expect(st.snapshot('s1').awaitingInput).toBe(true);
    expect(st.atMenu('s1')).toBe(false);   // an API failure leaves the prompt, not a menu
  });
});

