import { describe, expect, it, vi } from 'vitest';
import type { ControlDispatcher } from './dispatch';
import { OpencodeControlBridge, type ClientMcpOptions } from './opencode-mcp';

function setup(o: { endpoint?: { url: string; headers: Record<string, string> } | null } = {}) {
  const opened: ClientMcpOptions[] = [];
  const closed: string[] = [];
  const runs: Array<[string, string, unknown]> = [];
  const dispatcher = {
    catalog: () => [{ name: 'list_sessions', description: 'd', inputSchema: { type: 'object' } }],
    run: vi.fn(async (caller: string, tool: string, args: unknown) => { runs.push([caller, tool, args]); if (tool === 'boom') throw new Error('nope'); return [{ sessionId: caller }]; }),
  } as unknown as ControlDispatcher;
  const bridge = new OpencodeControlBridge({
    connect: (opts) => { opened.push(opts); return { close: async () => { closed.push(opts.directory!); } }; },
    endpoint: async () => (o.endpoint === undefined ? { url: 'http://127.0.0.1:4096', headers: { authorization: 'Basic x' } } : o.endpoint),
    ideSessionFor: (id) => (id === 'ses_mine' ? 'ide1' : null),
    dispatcher: () => dispatcher,
  });
  return { bridge, opened, closed, runs };
}

describe('OpencodeControlBridge', () => {
  it('opens one connection per folder with IDE opencode sessions', async () => {
    const { bridge, opened } = setup();
    await bridge.sync(['/a', '/b', '/a']);
    await bridge.sync(['/a', '/b']);
    expect(opened.map((o) => o.directory)).toEqual(['/a', '/b']);
    expect(opened[0]).toMatchObject({ name: 'yuri-ide', url: 'http://127.0.0.1:4096', headers: { authorization: 'Basic x' } });
    expect(opened[0]!.tools.map((t) => t.name)).toEqual(['list_sessions']);
  });

  it("closes a folder's connection when its last session goes", async () => {
    const { bridge, closed } = setup();
    await bridge.sync(['/a', '/b']);
    await bridge.sync(['/b']);
    expect(closed).toEqual(['/a']);
    await bridge.close();
    expect(closed).toEqual(['/a', '/b']);
  });

  it('waits for the service when it is down', async () => {
    const { bridge, opened } = setup({ endpoint: null });
    await bridge.sync(['/a']);
    expect(opened).toEqual([]);
  });

  it('refuses sessions the IDE does not own', async () => {
    const { bridge, opened, runs } = setup();
    await bridge.sync(['/a']);
    const tool = opened[0]!.tools[0]!;
    expect(await tool.handler({}, { sessionID: 'ses_theirs' })).toMatchObject({ isError: true, content: [{ text: 'These tools only work in Yuri IDE sessions.' }] });
    expect(await tool.handler({}, {})).toMatchObject({ isError: true });
    expect(runs).toEqual([]);
  });

  it('runs the tool as the owning IDE session', async () => {
    const { bridge, opened, runs } = setup();
    await bridge.sync(['/a']);
    const r = await opened[0]!.tools[0]!.handler({ projectId: 'p' }, { sessionID: 'ses_mine' });
    expect(runs).toEqual([['ide1', 'list_sessions', { projectId: 'p' }]]);
    expect(JSON.parse(r.content[0]!.text)).toEqual([{ sessionId: 'ide1' }]);
  });
});
