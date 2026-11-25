// apps/daemon/src/ide/boot.ts
//
// Brings Yuri IDE up inside the daemon: start or reuse the session host, connect to it, attach to the
// user's own opencode service, and build the IdeService the WebSocket contract talks to. Never throws:
// a failure is returned so the daemon runs without the IDE (and says why) instead of not starting.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenCode } from '@opencode/client';
import { connectClientMcp } from '@opencode/client/mcp';
import { Service } from '@opencode/client/service';
import { IdeStore } from '@yuri/memory-engine';
import { findExecutable } from '../system-path';
import { claudeAdapter } from './agents/claude-launcher';
import { IdeAdapterRegistry, plainAdapter } from './agents/core';
import { OpencodeIdeAdapter, opencodeAdapter } from './agents/opencode';
import { ControlDispatcher } from './control/dispatch';
import { OpencodeControlBridge, type ConnectClientMcp } from './control/opencode-mcp';
import { TaskLog } from './team/log';
import { TeamOrchestrator } from './team/orchestrator';
import { buildTeamTools } from './team/team-tools';
import { HostClient } from './host-client';
import { IdeEditor } from './editor';
import { ensureHost } from './host-runtime';
import { idePaths } from './paths';
import { IdeService } from './service';
import { trashRootsFor, writeTrashRoots } from './trash-roots';

const firstExisting = (cands: string[]): string | null => cands.find((c) => fs.existsSync(c)) ?? null;
// The bundle is CJS (__dirname = dist); under `tsx` in dev the source runs as ESM with no __dirname,
// and the cwd is the daemon package (as resolvePluginPath assumes too).
const HERE = typeof __dirname === 'string' ? __dirname : path.join(process.cwd(), 'src', 'ide');

/** The yuri-ide-events plugin: beside daemon/dist when packaged, apps/daemon/resources in the workspace. */
export function resolveIdePluginDir(here = HERE): string | null {
  return firstExisting([path.join(here, '..', 'yuri-ide-events'), path.join(here, '..', 'resources', 'yuri-ide-events'), path.join(here, '..', '..', 'resources', 'yuri-ide-events')]);
}

/** The host bundle: next to the daemon bundle, or the workspace build when the daemon runs from src. */
export function resolveHostScript(here = HERE): string | null {
  return firstExisting([path.join(here, 'yuri-ide-host.cjs'), path.join(here, '..', 'dist', 'yuri-ide-host.cjs'), path.join(here, '..', '..', 'dist', 'yuri-ide-host.cjs')]);
}

/** The user's opencode service endpoint (url + auth headers) for the client-MCP connection; null while it is down. */
async function userServiceEndpoint(): Promise<{ url: string; headers: Record<string, string> } | null> {
  const ep: any = await Service.discover({ version: (v: string) => Number(String(v).split('.')[0]) >= 2 }).catch(() => null);
  return ep ? { url: ep.url, headers: (Service.headers(ep) ?? {}) as Record<string, string> } : null;
}

/** The user's own opencode v2 service, discovered like the notch's watcher does; null while it is down. */
function userServiceConnector(): () => Promise<unknown | null> {
  let cached: { url: string; client: unknown } | null = null;
  return async () => {
    const ep: any = await Service.discover({ version: (v: string) => Number(String(v).split('.')[0]) >= 2 }).catch(() => null);
    if (!ep) { cached = null; return null; }
    if (!cached || cached.url !== ep.url) cached = { url: ep.url, client: OpenCode.make({ baseUrl: ep.url, headers: Service.headers(ep) ?? {} }) };
    return cached.client;
  };
}

export async function startIde(d: {
  db: ConstructorParameters<typeof IdeStore>[0];
  broadcast(m: object): void;
  onOpencodeOwned(ids: ReadonlySet<string>): void;
  /** A desktop notification via the primary window (agent control `notify_user`). */
  notify?(title: string, body: string): boolean;
  log(msg: string): void;
}): Promise<{ ok: true; service: IdeService; stop(): void } | { ok: false; error: string }> {
  try {
    const paths = idePaths();
    const hostScript = resolveHostScript();
    const pluginDir = resolveIdePluginDir();
    if (!hostScript) return { ok: false, error: 'The Yuri IDE session host is not built (run the daemon build).' };
    if (!pluginDir) return { ok: false, error: 'The Yuri IDE hook plugin is missing.' };
    // The host is replaced whenever its bundle changes, so a rebuild never talks to an old host.
    const version = createHash('sha256').update(fs.readFileSync(hostScript)).digest('hex').slice(0, 12);
    const packaged = !!process.versions.electron;

    let service: IdeService | null = null;
    const { sockPath } = await ensureHost({ paths, version, execPath: process.execPath, hostScript, packaged, log: d.log });
    const host = new HostClient({ sockPath, onEvent: (e) => service?.onHostEvent(e), onReconnect: () => { void service?.onHostReconnect(); } });
    await host.connect();

    const opencode = new OpencodeIdeAdapter({ connect: userServiceConnector(), emit: (e) => service?.onOpencodeEvent(e) });
    // The agent control proxy ships in the hook plugin; sessions reach the host's control socket through it.
    const controlProxy = { nodePath: process.execPath, scriptPath: path.join(pluginDir, 'scripts', 'control.cjs'), packaged };
    const adapters = new IdeAdapterRegistry();
    adapters.register(claudeAdapter({ pluginDir, eventsPath: paths.eventsFile, nodePath: process.execPath, packaged, control: { ...controlProxy, sock: paths.controlSock } }));
    adapters.register(opencodeAdapter());
    adapters.register(plainAdapter);

    const ideStore = new IdeStore(d.db);
    ideStore.ensureHomeProject(os.homedir());
    service = new IdeService({
      store: ideStore, host, opencode, adapters, broadcast: d.broadcast,
      exists: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
      pluginDir, claudePath: () => findExecutable('claude') ?? 'claude', eventsPath: paths.eventsFile,
      onOpencodeOwned: d.onOpencodeOwned,
      control: { proxy: controlProxy, sock: paths.controlSock, promptsDir: path.join(paths.tasksDir, 'prompts') },
      ...(d.notify ? { notify: d.notify } : {}),
      onState: (st) => { writeTrashRoots(paths.trashRoots, trashRootsFor(st.projects, os.homedir())); },
    });
    try { writeTrashRoots(paths.trashRoots, trashRootsFor(service.state().projects, os.homedir())); } catch (e) { d.log(`ide: trash list not written: ${(e as Error).message}`); }
    // Team mode: the coordination log streams each message to every window as it is written.
    const team = new TeamOrchestrator({ svc: service, log: new TaskLog(paths.tasksDir, (message) => d.broadcast({ type: 'ide_task_message', message })) });
    service.team = team;
    service.control = new ControlDispatcher(service, buildTeamTools(team), d.log);
    const bridge = new OpencodeControlBridge({
      connect: connectClientMcp as unknown as ConnectClientMcp, endpoint: userServiceEndpoint,
      ideSessionFor: (id) => opencode.ideSessionFor(id), dispatcher: () => service?.control ?? null, log: d.log,
    });
    service.opencodeBridge = bridge;
    service.startTitleSync();
    service.syncOpencode();
    const editor = new IdeEditor({
      root: (id) => service?.state().projects.find((p) => p.id === id)?.path ?? null,
      broadcast: d.broadcast, lspDir: paths.lspDir,
    });
    service.editor = editor;
    opencode.start();
    await service.onHostReconnect();   // a reused host may already hold sessions and pending approvals
    const svc = service;
    // Worktrees made or removed outside Yuri (a terminal, another app) show up / go away. Read-only git.
    void svc.syncWorktrees(null).catch((e) => d.log(`ide: worktree sync failed: ${(e as Error).message}`));
    return { ok: true, service: svc, stop: () => { editor.dispose(); team.dispose(); void bridge.close(); svc.dispose(); opencode.stop(); host.close(); } };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
