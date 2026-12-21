import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:net';
import { clearLeftover, connectorMarker, isPortFree, PORT_WAIT_MS, type LeftoverDeps } from './local-process';

describe('isPortFree', () => {
  it('is false while something listens on the port, true once it is gone', async () => {
    const srv: Server = createServer();
    const port = await new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as { port: number }).port)));
    expect(await isPortFree(port)).toBe(false);
    await new Promise<void>((r) => srv.close(() => r()));
    expect(await isPortFree(port)).toBe(true);
  });

  it('waits 15 min for a first-run download before giving up', () => {
    expect(PORT_WAIT_MS).toBe(15 * 60_000);
  });
});

// 2026-12-21: WhatsApp and Gmail both failed to connect with "Port … is already in use". Their
// local servers from the run before had outlived Yuri and still held the ports.
describe('clearLeftover', () => {
  /** A port held by `holder` until a signal it obeys arrives. */
  function world(holder: { pid: number; marker: string | null | undefined; obeys: Array<'SIGTERM' | 'SIGKILL'> } | null) {
    let held = holder !== null;
    const signals: Array<[number, string]> = [];
    const deps: LeftoverDeps = {
      portFree: async () => !held,
      listenerPid: () => (held && holder ? holder.pid : null),
      envMarker: () => holder?.marker,
      kill: (pid, signal) => {
        signals.push([pid, signal]);
        if (holder && pid === holder.pid && holder.obeys.includes(signal)) held = false;
      },
      sleep: async () => {},
    };
    return { deps, signals };
  }

  it('does nothing when the port is free', async () => {
    const w = world(null);
    expect(await clearLeftover(8765, 'whatsapp', w.deps)).toEqual({ free: true });
    expect(w.signals).toEqual([]);
  });

  it("stops a server that carries this account's marker and reports the port free", async () => {
    const w = world({ pid: 4242, marker: connectorMarker('whatsapp'), obeys: ['SIGTERM'] });
    expect(await clearLeftover(8765, 'whatsapp', w.deps)).toEqual({ free: true, cleared: true, pid: 4242 });
    expect(w.signals).toEqual([[4242, 'SIGTERM']]);
  });

  it('kills it when it ignores the polite stop', async () => {
    const w = world({ pid: 4242, marker: connectorMarker('whatsapp'), obeys: ['SIGKILL'] });
    expect(await clearLeftover(8765, 'whatsapp', w.deps)).toEqual({ free: true, cleared: true, pid: 4242 });
    expect(w.signals).toEqual([[4242, 'SIGTERM'], [4242, 'SIGKILL']]);
  });

  it("never touches a process without the marker (the user's own server on that port)", async () => {
    const w = world({ pid: 4242, marker: null, obeys: ['SIGTERM', 'SIGKILL'] });
    expect(await clearLeftover(8765, 'whatsapp', w.deps)).toEqual({ free: false, pid: 4242 });
    expect(w.signals).toEqual([]);
  });

  it('never touches a process whose environment could not be read', async () => {
    const w = world({ pid: 4242, marker: undefined, obeys: ['SIGTERM', 'SIGKILL'] });
    expect(await clearLeftover(8765, 'whatsapp', w.deps)).toEqual({ free: false, pid: 4242 });
    expect(w.signals).toEqual([]);
  });

  it("never touches another account's server", async () => {
    const w = world({ pid: 4242, marker: connectorMarker('google'), obeys: ['SIGTERM', 'SIGKILL'] });
    expect(await clearLeftover(8765, 'whatsapp', w.deps)).toEqual({ free: false, pid: 4242 });
    expect(w.signals).toEqual([]);
  });

  it('says the port is still taken when the holder cannot be found', async () => {
    const w = world({ pid: 4242, marker: connectorMarker('whatsapp'), obeys: [] });
    w.deps.listenerPid = () => null;
    expect(await clearLeftover(8765, 'whatsapp', w.deps)).toEqual({ free: false });
    expect(w.signals).toEqual([]);
  });

  it('gives a marker with no whitespace, whatever the account is called', () => {
    expect(connectorMarker('my custom server')).toBe('my_custom_server');
    expect(connectorMarker('google')).toBe('google');
  });
});
