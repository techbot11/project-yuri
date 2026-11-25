import { describe, expect, it, vi } from 'vitest';
import { OpencodeIdeAdapter, ServiceUnavailable, opencodeAdapter, type IdeDaemonEvent } from './opencode';

const OC = 'ses_e9d7deab5ffevK1tVe686WfiTS';

function fakeClient() {
  return {
    session: {
      create: vi.fn(async () => ({ data: { id: OC } })),
      prompt: vi.fn(async () => ({})),
      interrupt: vi.fn(async () => ({})),
      form: { reply: vi.fn(async () => ({})) },
    },
    permission: { reply: vi.fn(async () => ({})) },
    message: { list: vi.fn(async () => ({ data: [] })) },
    event: { subscribe: vi.fn(() => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) })) },
  };
}

function setup(client: any = fakeClient()) {
  const events: IdeDaemonEvent[] = [];
  const a = new OpencodeIdeAdapter({ connect: async () => client, emit: (e) => events.push(e) });
  a.owns(new Map([[OC, 'ide1']]));
  return { a, client, events };
}

describe('OpencodeIdeAdapter', () => {
  it('create sends location.directory and title, and no metadata or permissions', async () => {
    const { a, client } = setup();
    await expect(a.create({ directory: '/code/yuri', title: 'fix auth' })).resolves.toEqual({ resumeId: OC });
    expect(client.session.create).toHaveBeenCalledWith({ location: { directory: '/code/yuri' }, title: 'fix auth' });
  });

  it('deltas for an owned session stream as chat items; other sessions are ignored', () => {
    const { a, events } = setup();
    a.dispatch({ type: 'session.text.delta', data: { sessionID: OC, assistantMessageID: 'msg_1', ordinal: 0, delta: 'Hel' } });
    a.dispatch({ type: 'session.text.delta', data: { sessionID: OC, assistantMessageID: 'msg_1', ordinal: 0, delta: 'lo' } });
    a.dispatch({ type: 'session.text.delta', data: { sessionID: 'ses_other', assistantMessageID: 'msg_2', ordinal: 0, delta: 'x' } });
    const chat = events.filter((e): e is Extract<IdeDaemonEvent, { event: 'chat' }> => e.event === 'chat');
    expect(chat).toHaveLength(2);
    expect(chat[1]).toMatchObject({ sessionId: 'ide1', items: [{ kind: 'assistant', text: 'Hello', partial: true }] });
  });

  it('a failed turn shows its error in the chat (sign-in flagged for an auth failure) before the turn ends', () => {
    const { a, events } = setup();
    a.dispatch({ id: 'evt_1', type: 'session.execution.failed', data: { sessionID: OC, error: { type: 'provider.auth', message: 'Invalid credential', status: 401 } } });
    a.dispatch({ id: 'evt_2', type: 'session.execution.failed', data: { sessionID: OC, error: { type: 'provider.overloaded', message: 'Busy' } } });
    const items = events.flatMap((e) => (e.event === 'chat' ? e.items : []));
    expect(items).toEqual([
      expect.objectContaining({ kind: 'error', id: 'oc-error:evt_1', text: 'opencode: Invalid credential (401)', signIn: true }),
      expect.objectContaining({ kind: 'error', id: 'oc-error:evt_2', text: 'opencode: Busy' }),
    ]);
    expect((items[1] as any).signIn).toBeUndefined();
    expect(events.filter((e) => e.event === 'opencode_turn_end')).toHaveLength(2);
  });

  it('tool calls and results map to tool rows', () => {
    const { a, events } = setup();
    a.dispatch({ type: 'session.tool.called', data: { sessionID: OC, id: 'call_1', input: { command: 'echo hi' } } });
    a.dispatch({ type: 'session.tool.success', data: { sessionID: OC, id: 'call_1', content: [{ type: 'text', text: 'hi\n' }] } });
    const items = events.flatMap((e) => (e.event === 'chat' ? e.items : []));
    expect(items).toEqual([
      expect.objectContaining({ kind: 'tool', id: 'call_1', text: 'echo hi' }),
      expect.objectContaining({ kind: 'tool_result', id: 'call_1:result', output: 'hi\n' }),
    ]);
  });

  it('permission.asked for an owned session emits opencode_permission, and the reply goes to the service', async () => {
    const { a, client, events } = setup();
    a.dispatch({ type: 'permission.asked', data: { id: 'per_1', sessionID: OC, action: 'bash', resources: ['rm -rf build'] } });
    expect(events).toContainEqual(expect.objectContaining({ event: 'opencode_permission', sessionId: 'ide1', nativeId: 'per_1', title: 'bash: rm -rf build' }));
    await expect(a.replyPermission('per_1', 'once')).resolves.toBe(true);
    expect(client.permission.reply).toHaveBeenCalledWith({ sessionID: OC, requestID: 'per_1', decision: 'once' });
  });

  it('service down: create refuses with ServiceUnavailable, prompts are refused, no throw from the event loop', async () => {
    const events: IdeDaemonEvent[] = [];
    const a = new OpencodeIdeAdapter({ connect: async () => null, emit: (e) => events.push(e) });
    await expect(a.create({ directory: '/x', title: 't' })).rejects.toBeInstanceOf(ServiceUnavailable);
    await expect(a.prompt(OC, 'hi')).rejects.toBeInstanceOf(ServiceUnavailable);
    expect(() => a.dispatch({ type: 'garbage', data: 42 })).not.toThrow();
    expect(events).toContainEqual({ event: 'opencode_available', available: false });
  });

  it('opencode terminal launch spec runs opencode -s <resumeId> through the login shell', () => {
    const spec = opencodeAdapter().buildLaunchSpec({ sessionId: 'ide1', resumeId: OC });
    expect(spec.args.slice(-4)).toEqual(['exec opencode "$@"', '--', '-s', OC]);
    expect(() => opencodeAdapter().buildLaunchSpec({ sessionId: 'ide1', resumeId: '--help' })).toThrow();
  });
});
