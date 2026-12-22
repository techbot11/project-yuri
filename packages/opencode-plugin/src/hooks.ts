import type { PermissionEvaluation } from '@opencode/plugin/promise/permission';
import type { SessionContext } from '@opencode/plugin/promise/session';
import type { DaemonClient } from './client.js';

/**
 * Adds Yuri's brief to every request. Asked fresh each time (the brief follows the session's
 * directory and memory as they change); a failure adds nothing rather than failing the turn.
 */
export async function onContext(client: DaemonClient, e: Pick<SessionContext, 'sessionID' | 'system'>): Promise<void> {
  const r = await client.call<unknown>('brief', { sessionID: e.sessionID });
  if (r.ok && typeof r.value === 'string' && r.value.trim()) e.system.push({ type: 'text', text: r.value });
}

/**
 * Routine grants. Only an `ask` is ever raised, and only to `allow` on an explicit
 * `{allow:true}` — a deny is never lifted, and any failure leaves the ask (fail closed).
 */
export async function onEvaluate(
  client: DaemonClient,
  e: Pick<PermissionEvaluation, 'sessionID' | 'action' | 'resources' | 'effect' | 'source'>,
  shellInputs?: ShellInputs,
): Promise<void> {
  if (e.effect !== 'ask') return;
  const callID = e.source?.type === 'tool' ? e.source.id : undefined;
  const r = await client.call<{ allow?: unknown }>('grant.check', {
    sessionID: e.sessionID,
    action: e.action,
    resources: [...e.resources],
    ...(e.action === 'shell' && shellInputs ? { commands: callID ? shellInputs.matching(callID, e.resources) : [] } : {}),
  });
  if (r.ok && r.value && r.value.allow === true) e.effect = 'allow';
}

/**
 * What a command started in her server must not inherit: the server's own password, and the config that holds
 * the plugin and endpoint bearers. With them a command could answer her cards itself.
 */
export const SCRUBBED_ENV = ['OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_CONFIG_CONTENT'] as const;

/** Removes them from one command's environment (opencode drops `undefined` values before it spawns). */
export function onShellCreateBefore(e: { env?: Record<string, string | undefined> }): void {
  if (!e.env) return;
  for (const key of SCRUBBED_ENV) e.env[key] = undefined;
}

export interface ShellInput { command: string; workdir?: string }

/**
 * The shell tool's own input, kept per tool call. A shell permission ask carries only `resources`: the line's
 * simple commands one by one, with `cd`, `VAR=x`, `export …` and the tool's `workdir` left out, so nobody could
 * judge what really runs from them. `tool.execute.before` fires first with the whole input; the ask names the
 * same tool call. In code mode several shell calls share one id, so every input whose text holds all the asked
 * resources is a candidate, and the daemon allows only when all of them would be allowed (the real one is always
 * among them). Bounded: the oldest tool call is dropped past `maxCalls`.
 */
export class ShellInputs {
  private readonly byCall = new Map<string, ShellInput[]>();
  /** Tool calls that ran more shell commands than are kept: the real one may be gone, so none is offered. */
  private readonly overflowed = new Set<string>();
  constructor(private readonly maxCalls = 200, private readonly maxPerCall = 20) {}

  remember(callID: string, input: unknown): void {
    const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    if (typeof i.command !== 'string' || !i.command) return;
    const list = this.byCall.get(callID) ?? [];
    this.byCall.delete(callID);
    list.push({ command: i.command, ...(typeof i.workdir === 'string' && i.workdir ? { workdir: i.workdir } : {}) });
    if (list.length > this.maxPerCall) this.overflowed.add(callID);
    this.byCall.set(callID, list.slice(-this.maxPerCall));
    while (this.byCall.size > this.maxCalls) {
      const oldest = this.byCall.keys().next().value as string;
      this.byCall.delete(oldest);
      this.overflowed.delete(oldest);
    }
  }

  /** The inputs of this tool call that the resources could have been cut from; none when it cannot tell. */
  matching(callID: string, resources: ReadonlyArray<string>): ShellInput[] {
    const asked = resources.map((r) => r.trim()).filter((r) => r && r !== '*');
    if (!asked.length || this.overflowed.has(callID)) return [];
    const found = (this.byCall.get(callID) ?? []).filter((input) => asked.every((r) => input.command.includes(r)));
    return found.length > 5 ? [] : found;
  }
}

/**
 * The `yuri` MCP tools that take the stamp. Only the two meta tools: the hub's direct tools have
 * the platform's own (often strict) schemas, which would reject an extra `yuri_session`, and
 * opencode's `_meta` already carries the session for every MCP call. The plugin's own tools read
 * the session from their ToolContext, so they need no stamp either.
 */
const STAMPED = new Set(['yuri_use_connected_tool', 'yuri_find_connected_tools']);

/**
 * Stamps the real session on the `yuri` MCP meta tools, overwriting whatever the model put there.
 * An MCP call fires this twice (`execute`, then `yuri_<tool>`); only the second is a yuri call.
 * The endpoint prefers opencode's own `_meta` session, so this is the fallback.
 */
export function onExecuteBefore(e: { tool: string; sessionID: string; input: unknown; id?: string }, shellInputs?: ShellInputs): void {
  if (e.tool === 'shell' && shellInputs && typeof e.id === 'string') shellInputs.remember(e.id, e.input);
  if (!STAMPED.has(e.tool)) return;
  if (!e.input || typeof e.input !== 'object' || Array.isArray(e.input)) return;
  (e.input as Record<string, unknown>).yuri_session = e.sessionID;
}
