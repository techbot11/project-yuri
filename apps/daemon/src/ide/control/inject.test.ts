import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTO_ALLOWED_CONTROL_TOOLS, CONTROL_TOOL_NAMES, controlMcpConfigArg, controlMcpServerForSdk, mintControlToken, writeRolePrompt } from './inject';

const PROXY = path.resolve(__dirname, '../../../resources/yuri-ide-events/scripts/control.cjs');
const dirs: string[] = [];
const cleanup: Array<() => void> = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync('/tmp/yii-'); dirs.push(d); return d; };

/** A fake control socket answering each call with `answer(call)`. */
async function fakeSocket(answer: (c: any) => object): Promise<{ sock: string; calls: any[] }> {
  const sock = path.join(tmp(), 'c.sock');
  const calls: any[] = [];
  const srv = net.createServer((s) => {
    s.setEncoding('utf8');
    let buf = '';
    s.on('data', (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        const c = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        calls.push(c);
        s.write(`${JSON.stringify({ id: c.id, ...answer(c) })}\n`);
      }
    });
  });
  await new Promise<void>((r) => srv.listen(sock, () => r()));
  cleanup.push(() => srv.close());
  return { sock, calls };
}

/** Runs the proxy with `env`, sends JSON-RPC lines, resolves with the replies by id. */
async function proxy(env: Record<string, string>, msgs: object[]): Promise<Map<number, any>> {
  const child = spawn(process.execPath, [PROXY], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const replies = new Map<number, any>();
  let out = '';
  const want = msgs.filter((m: any) => m.id !== undefined).length;
  const done = new Promise<void>((resolve) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      out += d;
      let i;
      while ((i = out.indexOf('\n')) !== -1) { const m = JSON.parse(out.slice(0, i)); out = out.slice(i + 1); replies.set(m.id, m); }
      if (replies.size >= want) resolve();
    });
  });
  for (const m of msgs) child.stdin.write(`${JSON.stringify(m)}\n`);
  await done;
  child.stdin.end();
  child.kill();
  return replies;
}

describe('control proxy', () => {
  it('lists tools from the socket and sends the session and token', async () => {
    const { sock, calls } = await fakeSocket((c) => (c.tool === '__list__' ? { ok: true, result: [{ name: 'list_sessions', inputSchema: { type: 'object' } }] } : { ok: true, result: { hi: 1 } }));
    const r = await proxy({ YURI_IDE_CONTROL_SOCK: sock, YURI_IDE_SESSION_ID: 's1', YURI_IDE_CONTROL_TOKEN: 'tok' }, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sessions', arguments: { projectId: 'p' } } },
    ]);
    expect(r.get(1).result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'yuri-ide' } });
    expect(r.get(2).result.tools.map((t: any) => t.name)).toEqual(['list_sessions']);
    expect(JSON.parse(r.get(3).result.content[0].text)).toEqual({ hi: 1 });
    expect(calls.find((c) => c.tool === 'list_sessions')).toMatchObject({ sessionId: 's1', token: 'tok', args: { projectId: 'p' } });
  });

  it('returns tool errors as isError', async () => {
    const { sock } = await fakeSocket(() => ({ ok: false, error: 'No session "x" in this project.' }));
    const r = await proxy({ YURI_IDE_CONTROL_SOCK: sock, YURI_IDE_SESSION_ID: 's1', YURI_IDE_CONTROL_TOKEN: 'tok' }, [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_prompt', arguments: {} } },
      { jsonrpc: '2.0', id: 2, method: 'nope' },
    ]);
    expect(r.get(1).result).toMatchObject({ isError: true, content: [{ text: 'No session "x" in this project.' }] });
    expect(r.get(2).error.code).toBe(-32601);
  });

  it('serves no tools outside Yuri IDE', async () => {
    const r = await proxy({ YURI_IDE_CONTROL_SOCK: '${YURI_IDE_CONTROL_SOCK}' }, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
    expect(r.get(1).result.tools).toEqual([]);
  });
});

describe('injection', () => {
  const proxyPaths = { nodePath: '/n', scriptPath: '/p/control.cjs', packaged: true };

  it('mcp-config holds placeholders, never the token', () => {
    const { token } = mintControlToken();
    const cfg = controlMcpConfigArg(proxyPaths);
    expect(cfg).not.toContain(token);
    expect(JSON.parse(cfg).mcpServers['yuri-ide']).toMatchObject({
      command: '/n', args: ['/p/control.cjs'],
      env: { YURI_IDE_CONTROL_TOKEN: '${YURI_IDE_CONTROL_TOKEN}', YURI_IDE_SESSION_ID: '${YURI_IDE_SESSION_ID}', ELECTRON_RUN_AS_NODE: '1' },
    });
    // The SDK serialises mcpServers into the CLI's argv: placeholders there too, the token only in env.
    const sdk = controlMcpServerForSdk(proxyPaths)
    expect(JSON.stringify(sdk)).not.toContain(token);
    expect(sdk).toMatchObject({ 'yuri-ide': { env: { YURI_IDE_CONTROL_TOKEN: '${YURI_IDE_CONTROL_TOKEN}' } } });
  });

  it('create_terminal and write_terminal are not auto-allowed', () => {
    expect(AUTO_ALLOWED_CONTROL_TOOLS).toContain('mcp__yuri-ide__list_sessions');
    expect(AUTO_ALLOWED_CONTROL_TOOLS).toContain('mcp__yuri-ide__team_request_gate');
    expect(AUTO_ALLOWED_CONTROL_TOOLS).not.toContain('mcp__yuri-ide__create_terminal');
    expect(AUTO_ALLOWED_CONTROL_TOOLS).not.toContain('mcp__yuri-ide__write_terminal');
    expect(AUTO_ALLOWED_CONTROL_TOOLS).toHaveLength(CONTROL_TOOL_NAMES.length - 2);
  });

  it('a minted token matches its hash', () => {
    const { token, hash } = mintControlToken();
    expect(createHash('sha256').update(token).digest('hex')).toBe(hash);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('role prompts are 0600 and refuse odd session ids', () => {
    const dir = path.join(tmp(), 'prompts');
    const f = writeRolePrompt(dir, 'abc123', 'You are the builder.');
    expect(fs.readFileSync(f, 'utf8')).toBe('You are the builder.');
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(() => writeRolePrompt(dir, '../x', 'y')).toThrow();
  });
});
