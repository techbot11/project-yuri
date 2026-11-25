// apps/daemon/src/ide/host/main.ts
//
// Entry of the yuri-ide session host: a detached process that owns every IDE PTY (and, from the chat
// task on, every Claude chat) so they survive daemon restarts (spec §5.1). Bundled on its own as
// dist/yuri-ide-host.cjs; started by the daemon's host runtime with YURI_IDE_HOST_SOCK set.

import type { IdeApprovalRequest, IdePermissionMode, IdeSessionStatus } from '@yuri/shared-types';
import { startClaudeChat, type ApprovalAnswer, type ChatHooks, type ClaudeChatOptions, type QueryFn } from '../agents/claude-chat';
import os from 'node:os';
import { idePaths } from '../paths';
import { ChatManager } from './chat-manager';
import { ControlGrants, revokeOnExit, startControlServer } from './control-server';
import { EventsTail, StatusProjection } from './events';
import { PtyManager, ensureSpawnHelperExecutable, type PtySpawn } from './pty-manager';
import type { HostEvent } from './protocol';
import { startHostServer, type HostHandlers } from './server';

const VERSION = process.env.YURI_IDE_HOST_VERSION ?? 'dev';

async function main(): Promise<void> {
  const ptyModulePath = require.resolve('node-pty');
  ensureSpawnHelperExecutable(ptyModulePath);
  const nodePty = require('node-pty') as typeof import('node-pty');
  const spawn: PtySpawn = (file, args, o) =>
    nodePty.spawn(file, args, { name: 'xterm-256color', cwd: o.cwd, env: o.env as Record<string, string>, cols: o.cols, rows: o.rows });

  let broadcast: (e: HostEvent) => void = () => {};
  const grants = new ControlGrants();
  const ptys = new PtyManager({ spawn, emit: (e) => { revokeOnExit(grants, e); broadcast(e); } });
  const chats = new ChatManager({ emit: (e) => broadcast(e) });
  const status = new StatusProjection();
  const paths = idePaths();
  const tail = new EventsTail({
    path: process.env.YURI_IDE_EVENTS_PATH ?? paths.eventsFile,
    onEvent: (ev) => {
      if (ev.resumeId && ev.event === 'SessionStart') broadcast({ event: 'resume_id', sessionId: ev.sessionId, resumeId: ev.resumeId });
      const s = status.apply(ev);
      if (s) broadcast({ event: 'status', sessionId: ev.sessionId, status: s });
      broadcast({ event: 'hook', sessionId: ev.sessionId, name: ev.event, ...(ev.notificationType ? { notificationType: ev.notificationType } : {}), ...(ev.skillName ? { skillName: ev.skillName } : {}) });
    },
  });
  tail.start();
  // The SDK is ESM-only and heavy: loaded on the first chat, not at host start.
  let sdkQuery: QueryFn | null = null;
  const loadSdk = async (): Promise<QueryFn> => {
    if (!sdkQuery) sdkQuery = (await import('@anthropic-ai/claude-agent-sdk')).query as unknown as QueryFn;
    return sdkQuery;
  };

  // The agent control socket: calls are checked here and run in the daemon once it says it is ready
  // (`control.ready`), so a call is never pushed to a daemon still building its service.
  let daemonReady = false;
  const control = await startControlServer({
    sockPath: process.env.YURI_IDE_CONTROL_SOCK ?? paths.controlSock,
    grants,
    forward: (c) => broadcast({ event: 'control_call', ...c }),
    daemonConnected: () => daemonReady,
  });

  const handlers: HostHandlers = {
    ping: () => ({ version: VERSION }),
    'pty.start': (a: { sessionId: string; file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; cols?: number; rows?: number }) => {
      ptys.start(a.sessionId, { file: a.file, args: a.args, cwd: a.cwd, env: { ...a.env, TERM: 'xterm-256color' }, cols: a.cols ?? 120, rows: a.rows ?? 32 });
      return null;
    },
    'pty.input': (a: { sessionId: string; data: string }) => { ptys.input(a.sessionId, a.data); return null; },
    'pty.resize': (a: { sessionId: string; cols: number; rows: number }) => { ptys.resize(a.sessionId, a.cols, a.rows); return null; },
    'pty.submit': (a: { sessionId: string; text: string }) => ptys.submitPrompt(a.sessionId, a.text).then(() => null),
    'pty.deliver': (a: { sessionId: string; text: string; mode: 'first' | 'settled' }) => {
      // Fire and forget: delivery can wait minutes for a turn to end.
      void ptys.deliverMessage(a.sessionId, a.text, a.mode === 'first' ? 'first' : 'settled', status);
      return null;
    },
    // Claude plan limits through the SDK's usage call: a session with a prompt that never comes, so no model call.
    'usage.limits': async (a: { claudePath: string; env: NodeJS.ProcessEnv }) => {
      const query = await loadSdk();
      const abort = new AbortController();
      async function* silent(): AsyncGenerator<never> { await new Promise<void>((r) => abort.signal.addEventListener('abort', () => r())); }
      // No settings, hooks or MCP servers of the user's: this session only answers the usage request.
      const session: any = query({ prompt: silent(), options: {
        cwd: os.homedir(), abortController: abort, pathToClaudeCodeExecutable: a.claudePath, persistSession: false, env: a.env,
        settingSources: [], strictMcpConfig: true, mcpServers: {},
      } });
      let timer: NodeJS.Timeout | undefined;
      try {
        const fn = session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
        if (typeof fn !== 'function') return null;
        return await Promise.race([fn.call(session, { skipBehaviors: true }), new Promise((r) => { timer = setTimeout(() => r(null), 30_000); })]);
      } catch { return null; } finally { if (timer) clearTimeout(timer); abort.abort(); try { session.close?.(); } catch { /* closed */ } }
    },
    'control.grant': (a: { sessionId: string; tokenHash: string }) => { grants.grant(a.sessionId, a.tokenHash); return null; },
    'control.revoke': (a: { sessionId: string }) => { grants.revoke(a.sessionId); return null; },
    'control.ready': () => { daemonReady = true; control.onDaemonConnected(); return null; },
    'control.reply': (a: { callId: string; ok: boolean; result?: unknown; error?: string }) => {
      control.reply(a.callId, a.ok ? { ok: true, result: a.result ?? null } : { ok: false, error: String(a.error ?? 'Failed') });
      return null;
    },
    'pty.stop': (a: { sessionId: string }) => { ptys.stop(a.sessionId); status.clear(a.sessionId); return null; },
    'chat.open': async (a: Omit<ClaudeChatOptions, keyof ChatHooks | 'query'>) => {
      const query = await loadSdk();
      chats.open(a.sessionId, (h) => startClaudeChat({ ...a, ...h, query }), (resumeId) => broadcast({ event: 'resume_id', sessionId: a.sessionId, resumeId }));
      return { items: chats.items(a.sessionId), queue: chats.queued(a.sessionId) };
    },
    'chat.send': (a: { sessionId: string; text: string }) => { chats.send(a.sessionId, a.text); return null; },
    'chat.queue': (a: { sessionId: string; text: string }) => chats.queue(a.sessionId, a.text),
    'chat.sendNow': (a: { sessionId: string; queuedId: string }) => { chats.sendNow(a.sessionId, a.queuedId); return null; },
    'chat.removeQueued': (a: { sessionId: string; queuedId: string }) => { chats.removeQueued(a.sessionId, a.queuedId); return null; },
    'chat.retract': (a: { sessionId: string }) => chats.retract(a.sessionId),
    'chat.interrupt': (a: { sessionId: string }) => chats.connection(a.sessionId)?.interrupt() ?? null,
    'chat.respond': (a: { id: string; answer: ApprovalAnswer }) => chats.respond(a.id, a.answer),
    'chat.setPermissionMode': (a: { sessionId: string; value: IdePermissionMode }) => chats.connection(a.sessionId)?.setPermissionMode(a.value) ?? null,
    'chat.setModel': (a: { sessionId: string; value: string | null }) => chats.connection(a.sessionId)?.setModel(a.value) ?? null,
    'chat.setEffort': (a: { sessionId: string; value: string | null }) => chats.connection(a.sessionId)?.setEffort(a.value) ?? null,
    'chat.readTask': (a: { sessionId: string; taskId: string }) => chats.connection(a.sessionId)?.readTask(a.taskId) ?? { kind: 'unavailable' },
    'chat.stopTask': (a: { sessionId: string; taskId: string }) => chats.connection(a.sessionId)?.stopTask(a.taskId) ?? null,
    'chat.models': (a: { sessionId: string }) => chats.connection(a.sessionId)?.listModels() ?? [],
    'chat.context': (a: { sessionId: string }) => chats.connection(a.sessionId)?.readContext() ?? null,
    'chat.items': (a: { sessionId: string }) => ({ items: chats.items(a.sessionId), queue: chats.queued(a.sessionId) }),
    'chat.close': (a: { sessionId: string }) => { chats.close(a.sessionId); status.clear(a.sessionId); return null; },
    snapshot: () => ({
      version: VERSION,
      sessions: [
        ...ptys.live().map((id) => ({ id, kind: 'pty' as const, replay: ptys.replay(id) })),
        ...chats.live().map((id) => ({ id, kind: 'chat' as const })),
      ],
      approvals: chats.pendingApprovals() as IdeApprovalRequest[],
      status: status.all() as Record<string, IdeSessionStatus>,
    }),
  };

  const sockPath = process.env.YURI_IDE_HOST_SOCK ?? idePaths().hostSock;
  const server = await startHostServer({
    sockPath, handlers,
    onClientChange: (connected) => { if (!connected) { daemonReady = false; control.onDaemonDisconnected(); } },
  });
  broadcast = server.broadcast;

  const shutdown = () => { tail.stop(); chats.closeAll(); ptys.stopAll(); void Promise.all([control.close(), server.close()]).then(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  console.log('yuri-ide-host ready');
}

main().catch((err) => {
  console.error('[yuri-ide-host] failed to start:', err);
  process.exit(1);
});
