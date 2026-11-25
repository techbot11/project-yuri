// apps/daemon/src/ide/agents/claude-chat.ts
//
// Claude Code in the IDE's chat view, on the Claude Agent SDK: one long-lived query() per session fed
// by an async inbox, the user's own config (settingSources), Yuri's yuri-ide-events plugin for status.
// Tool calls, questions (AskUserQuestion), plan approval (ExitPlanMode) and MCP elicitations all come
// back as approval requests; nothing here times out — the user answers, or the session closes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatItem, IdeApprovalRequest, IdePermissionMode } from '@yuri/shared-types';

export type ApprovalAnswer =
  | { behavior: 'allow'; updatedInput?: unknown; always?: boolean }
  | { behavior: 'deny'; message: string };

export interface ChatConnection {
  send(text: string, now?: boolean): void;
  interrupt(): Promise<void>;
  setPermissionMode(m: IdePermissionMode): Promise<void>;
  setModel(m: string | null): Promise<void>;
  setEffort(e: string | null): Promise<void>;
  listModels(): Promise<ChatModel[]>;
  readContext(): Promise<ContextView | null>;
  readTask(taskId: string): Promise<TaskOutput>;
  stopTask(taskId: string): Promise<void>;
  close(): void;
}

export interface ChatHooks {
  onItem(item: ChatItem): void;
  onResumeId(id: string): void;
  onTurnEnd(): void;
  requestApproval(r: Omit<IdeApprovalRequest, 'id' | 'createdAt'>, signal?: AbortSignal): Promise<ApprovalAnswer>;
}

/** The slice of the SDK's query() this module uses (typed loosely: the SDK's types move between versions). */
export type QueryFn = (args: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) => AsyncIterable<any> & {
  interrupt?(): Promise<void>;
  setPermissionMode?(m: string): Promise<void>;
  setModel?(m?: string): Promise<void>;
  supportedModels?(): Promise<Array<{ value: string; displayName?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] }>>;
  getContextUsage?(o: unknown): Promise<unknown>;
  applyFlagSettings?(s: Record<string, unknown>): Promise<void>;
  stopTask?(taskId: string): Promise<void>;
};

export type TaskOutput = { kind: 'output'; text: string; truncated: boolean } | { kind: 'unavailable' };
const TASK_TAIL_BYTES = 16 * 1024;
/** Errors that mean the agent is not signed in (or its sign-in expired). */
export const SIGN_IN_NEEDED = /isn’t signed in|isn't signed in|couldn’t sign in|authentication_failed|not logged in|run \/login|invalid api key|oauth token.*expired/i;
const taskKindOf = (type: unknown): 'agent' | 'command' | 'other' => {
  const t = typeof type === 'string' ? type : '';
  return t.includes('agent') ? 'agent' : /bash|shell/.test(t) ? 'command' : 'other';
};

/**
 * Where Claude Code writes background task output: `<tmp>/claude-<uid>/…/tasks/<id>.output`. The path comes from
 * the agent's stream, so it must resolve there (an agent could point it, or a symlink, anywhere it can read).
 */
export function isTaskOutputPath(real: string, tmpRoots: string[] = taskTmpRoots()): boolean {
  if (!real.endsWith('.output')) return false;
  return tmpRoots.some((t) => real.startsWith(t + path.sep) && /(^|\/)claude-[^/]+\/.+\/tasks\/[^/]+\.output$/.test(real.slice(t.length)));
}
const taskTmpRoots = (): string[] => [...new Set([os.tmpdir(), '/tmp', '/private/tmp'].map((t) => { try { return fs.realpathSync(t); } catch { return t; } }))];

/** The last 16 KB of a background task's output file: a regular file, never through a symlink, never blocking (FIFO). */
async function readTail(file: string): Promise<TaskOutput> {
  const real = await fs.promises.realpath(file).catch(() => null);
  // The real path must be a task output file, and the given path must not be a symlink to one elsewhere.
  if (!real || !isTaskOutputPath(real) || real !== (await fs.promises.realpath(path.dirname(file)).catch(() => '')) + path.sep + path.basename(file)) return { kind: 'unavailable' };
  const h = await fs.promises.open(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = await h.stat();
    if (!st.isFile()) return { kind: 'unavailable' };
    const { size } = st;
    const length = Math.min(size, TASK_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    await h.read(buf, 0, length, size - length);
    return { kind: 'output', text: buf.toString('utf8'), truncated: size > length };
  } finally { await h.close(); }
}

export interface ChatModel { id: string; label: string; efforts: string[] }
export interface ContextView { used: number; max: number; rows: { label: string; tokens: number; kind: 'used' | 'reserved' | 'free' }[] }

/** The SDK's context usage as the context popover draws it: deferred and empty categories left out. */
export function contextView(raw: unknown): ContextView | null {
  const u = raw as { totalTokens?: unknown; maxTokens?: unknown; categories?: unknown } | null;
  const max = Number(u?.maxTokens);
  if (!u || !(max > 0)) return null;
  const used = Number(u.totalTokens);
  const rows = (Array.isArray(u.categories) ? u.categories : [])
    .filter((r: any) => r && r.kind !== 'deferred' && Number(r.tokens) > 0)
    .map((r: any) => ({ label: String(r.name ?? ''), tokens: Number(r.tokens), kind: r.kind === 'buffer' ? 'reserved' as const : r.kind === 'free' ? 'free' as const : 'used' as const }));
  return { used: Number.isFinite(used) ? used : 0, max, rows };
}

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
/** An effort level from the UI: one of the SDK's names, or null for the model's default. Anything else throws. */
export function cleanEffort(v: unknown): string | null {
  if (v === null || v === undefined || v === '' || v === 'default') return null;
  if (typeof v === 'string' && EFFORTS.has(v)) return v;
  throw new Error('That is not an effort level');
}

export interface ClaudeChatOptions extends ChatHooks {
  sessionId: string;
  cwd: string;
  resumeId?: string | null;
  permissionMode: IdePermissionMode;
  model?: string | null;
  effort?: string | null;
  env: NodeJS.ProcessEnv;
  pluginDir: string;
  claudePath: string;
  /** The `yuri-ide` control server for this session, and the tools it may use without asking. */
  mcpServers?: Record<string, unknown>;
  allowedTools?: string[];
  query: QueryFn;
  now?: () => number;
}

const TO_SDK_MODE: Record<IdePermissionMode, string> = {
  ask: 'default', 'accept-edits': 'acceptEdits', plan: 'plan', auto: 'auto', 'full-access': 'bypassPermissions',
};
const QUESTION_TOOL = 'AskUserQuestion';
const PLAN_TOOL = 'ExitPlanMode';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const blocksOf = (content: unknown): any[] => (Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : []);

/** A one-line description of a tool call for the approval card and the tool row. */
export function toolSummary(name: string, input: any): string {
  if (!input || typeof input !== 'object') return '';
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? '';
  return str(v).split('\n')[0]!.slice(0, 200);
}

function resultText(content: unknown): string {
  return blocksOf(content).map((b) => (b?.type === 'text' ? str(b.text) : '')).join('\n').slice(0, 20_000);
}

function createInbox() {
  const pending: unknown[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const notify = () => { wake?.(); wake = null; };
  return {
    push(text: string, now = false) {
      pending.push({ type: 'user', ...(now ? { priority: 'now' } : {}), message: { role: 'user', content: text }, parent_tool_use_id: null });
      notify();
    },
    end() { ended = true; notify(); },
    async *messages(): AsyncGenerator<unknown> {
      for (;;) {
        while (pending.length) yield pending.shift();
        if (ended) return;
        await new Promise<void>((r) => { wake = r; });
      }
    },
  };
}

export function startClaudeChat(o: ClaudeChatOptions): ChatConnection {
  const now = o.now ?? Date.now;
  const inbox = createInbox();
  const abort = new AbortController();
  let userSeq = 0;

  const canUseTool = async (toolName: string, input: any, req: any) => {
    const kind: IdeApprovalRequest['kind'] = toolName === QUESTION_TOOL ? 'question' : toolName === PLAN_TOOL ? 'plan' : 'tool';
    const summary = toolSummary(toolName, input);
    const answer = await o.requestApproval({
      sessionId: o.sessionId,
      kind,
      title: kind === 'plan' ? 'Start on this plan' : summary ? `${toolName}: ${summary}` : toolName,
      detail: kind === 'plan' ? str(input?.plan) : [req?.decisionReason, req?.blockedPath && `Path: ${req.blockedPath}`].filter(Boolean).join('\n'),
      input,
      ...(kind === 'question' ? { questions: input?.questions } : {}),
      canAlways: kind === 'tool' && !req?.suppressAlwaysAllowRule,
    }, req?.signal);
    if (answer.behavior === 'deny') {
      return { behavior: 'deny', message: answer.message || (kind === 'plan' ? 'The user wants to keep planning. Ask what they would change.' : 'The user declined this action.') };
    }
    const updatedInput = answer.updatedInput !== undefined ? answer.updatedInput : input;
    if (kind === 'plan') q.setPermissionMode?.('default').catch(() => {});
    if (!answer.always) return { behavior: 'allow', updatedInput };
    // "Always" lasts for this session only; the user's saved rules are theirs to edit.
    const suggestions: any[] = Array.isArray(req?.suggestions) ? req.suggestions : [];
    return {
      behavior: 'allow', updatedInput,
      updatedPermissions: suggestions.length
        ? suggestions.map((u) => ({ ...u, destination: 'session' }))
        : [{ type: 'addRules', rules: [{ toolName }], behavior: 'allow', destination: 'session' }],
    };
  };

  const onElicitation = async (request: any, ctx: { signal?: AbortSignal }) => {
    const answer = await o.requestApproval({
      sessionId: o.sessionId, kind: 'elicitation',
      title: str(request?.message) || 'A tool server is asking for input',
      detail: `Asked by the "${str(request?.displayName) || str(request?.serverName)}" tool server.`,
      input: request?.requestedSchema ?? {},
      ...(request?.mode === 'url' ? { questions: { url: request.url } } : {}),
      canAlways: false,
    }, ctx?.signal);
    if (answer.behavior === 'deny') return { action: 'decline' };
    return answer.updatedInput !== undefined ? { action: 'accept', content: answer.updatedInput } : { action: 'accept' };
  };

  const q = o.query({
    prompt: inbox.messages(),
    options: {
      cwd: o.cwd,
      abortController: abort,
      pathToClaudeCodeExecutable: o.claudePath,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user', 'project', 'local'],
      includePartialMessages: true,
      permissionMode: TO_SDK_MODE[o.permissionMode],
      ...(o.permissionMode === 'full-access' ? { allowDangerouslySkipPermissions: true } : {}),
      ...(o.model ? { model: o.model } : {}),
      ...(o.effort ? { effort: o.effort } : {}),
      canUseTool,
      onElicitation,
      plugins: [{ type: 'local', path: o.pluginDir }],
      ...(o.mcpServers ? { mcpServers: o.mcpServers } : {}),
      ...(o.allowedTools?.length ? { allowedTools: o.allowedTools } : {}),
      ...(o.resumeId ? { resume: o.resumeId } : {}),
      env: o.env,
    },
  });

  // Streaming: text/thinking blocks of the top-level message, keyed `<message id>:<block index>`.
  let streamId: string | null = null;
  const blocks = new Map<string, ChatItem>();
  const streamed = new Set<string>();
  // Background tasks (a `run_in_background` shell, a background agent): one transcript row per task.
  const tasks = new Map<string, ChatItem>();
  const outputFiles = new Map<string, string>();
  const upsertTask = (id: string, patch: Partial<ChatItem>) => {
    const prev = tasks.get(id) ?? { kind: 'task' as const, id: `task:${id}`, taskId: id, taskKind: 'other' as const, text: '', status: 'running', at: now() };
    const next = { ...prev, ...patch };
    tasks.set(id, next);
    o.onItem(next);
  };

  const handle = (m: any) => {
    if (!m || typeof m !== 'object') return;
    if (m.parent_tool_use_id) return;   // sub-agent traffic is not part of this transcript
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init' && str(m.session_id)) o.onResumeId(m.session_id);
        else if (m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) {
          const running = new Set<string>();
          for (const t of m.tasks) {
            if (!t || t.ambient || !str(t.task_id)) continue;
            running.add(t.task_id);
            if (tasks.get(t.task_id)?.status !== 'running' || !tasks.has(t.task_id)) upsertTask(t.task_id, { taskKind: taskKindOf(t.task_type), text: str(t.description), status: 'running' });
          }
          // A task that left the running list without a notification has ended.
          for (const [id, t] of tasks) if (t.status === 'running' && !running.has(id)) upsertTask(id, { status: 'completed' });
        } else if (m.subtype === 'task_notification' && str(m.task_id)) {
          if (str(m.output_file)) outputFiles.set(m.task_id, m.output_file);
          if (tasks.has(m.task_id) || (!m.ambient && !m.skip_transcript)) upsertTask(m.task_id, { status: str(m.status) || 'completed' });
        }
        return;
      case 'stream_event': {
        const ev = m.event;
        if (ev?.type === 'message_start') { streamId = str(ev.message?.id) || null; return; }
        if (!streamId) return;
        const key = `${streamId}:${ev?.index ?? 0}`;
        if (ev?.type === 'content_block_start') {
          const k = ev.content_block?.type;
          if (k === 'text' || k === 'thinking') blocks.set(key, { kind: k === 'text' ? 'assistant' : 'thinking', id: key, text: '', partial: true, at: now() });
          return;
        }
        if (ev?.type === 'content_block_delta') {
          const b = blocks.get(key);
          if (!b) return;
          const more = ev.delta?.type === 'text_delta' ? str(ev.delta.text) : ev.delta?.type === 'thinking_delta' ? str(ev.delta.thinking) : '';
          if (!more) return;
          const next = { ...b, text: (b.text ?? '') + more };
          blocks.set(key, next);
          streamed.add(streamId);
          o.onItem(next);
        }
        return;
      }
      case 'assistant': {
        const id = str(m.message?.id);
        blocksOf(m.message?.content).forEach((b, i) => {
          const key = `${id}:${i}`;
          if (b?.type === 'tool_use') {
            o.onItem({ kind: 'tool', id: str(b.id) || key, tool: str(b.name), input: b.input, text: toolSummary(str(b.name), b.input), at: now() });
          } else if (b?.type === 'text' || b?.type === 'thinking') {
            const text = b.type === 'text' ? str(b.text) : str(b.thinking);
            if (!text.trim()) return;
            // Final form of a streamed block (or the whole block when nothing streamed).
            o.onItem({ kind: b.type === 'text' ? 'assistant' : 'thinking', id: key, text, partial: false, at: now() });
            blocks.delete(key);
          }
        });
        if (m.error) o.onItem({ kind: 'error', id: `error:${str(m.uuid) || id}`, text: `The request failed (${str(m.error)}).`, at: now(), ...(SIGN_IN_NEEDED.test(str(m.error)) ? { signIn: true } : {}) });
        return;
      }
      case 'user':
        for (const b of blocksOf(m.message?.content)) {
          if (b?.type !== 'tool_result') continue;
          o.onItem({ kind: 'tool_result', id: `${str(b.tool_use_id)}:result`, tool: str(b.tool_use_id), output: resultText(b.content), at: now() });
        }
        return;
      case 'result':
        if (m.is_error && m.subtype !== 'success') {
          const text = str(m.result) || `The turn ended with an error (${str(m.subtype)}).`;
          o.onItem({ kind: 'error', id: `result:${str(m.uuid) || now()}`, text, at: now(), ...(SIGN_IN_NEEDED.test(text) ? { signIn: true } : {}) });
        }
        o.onTurnEnd();
        return;
      default:
        return;
    }
  };

  void (async () => {
    try { for await (const m of q) handle(m); }
    catch (err) {
      if (!abort.signal.aborted) o.onItem({ kind: 'error', id: `crash:${now()}`, text: `The agent stopped: ${err instanceof Error ? err.message : String(err)}`, at: now() });
    } finally { o.onTurnEnd(); }
  })();

  return {
    send(text, priority = false) {
      userSeq += 1;
      o.onItem({ kind: 'user', id: `user:${now()}:${userSeq}`, text, at: now() });
      inbox.push(text, priority);
    },
    interrupt: () => q.interrupt?.() ?? Promise.resolve(),
    setPermissionMode: (mode) => q.setPermissionMode?.(TO_SDK_MODE[mode]) ?? Promise.resolve(),
    setModel: (model) => q.setModel?.(model ?? undefined) ?? Promise.resolve(),
    setEffort: (effort) => q.applyFlagSettings?.({ effortLevel: effort ?? undefined }) ?? Promise.resolve(),
    listModels: async () => ((await q.supportedModels?.()) ?? []).map((x) => ({
      id: x.value, label: x.displayName ?? x.value, efforts: x.supportsEffort ? (x.supportedEffortLevels ?? []).filter((e) => EFFORTS.has(e)) : [],
    })),
    readTask: async (taskId) => {
      const file = outputFiles.get(taskId);
      if (!file) return { kind: 'unavailable' };
      try { return await readTail(file); } catch { return { kind: 'unavailable' }; }
    },
    stopTask: async (taskId) => { if (tasks.has(taskId)) await q.stopTask?.(taskId); },
    readContext: async () => contextView(await q.getContextUsage?.({ detail: 'full' })),
    close() { inbox.end(); abort.abort(); },
  };
}
