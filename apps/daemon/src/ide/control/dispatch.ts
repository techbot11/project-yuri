// apps/daemon/src/ide/control/dispatch.ts
//
// The agent control tools behind the host's socket (and opencode's client MCP): lists the tools a caller
// may see and runs one. Team tools are listed only for sessions on a task team. A ControlError's message
// goes back to the agent as is; anything else is logged and answered with a plain sentence.

import type { IdeService } from '../service';
import { CONTROL_TOOL_NAMES } from './inject';
import { ControlError, resolveScope, type Scope } from './scope';
import { buildTerminalTools } from './terminal-tools';
import { buildSessionTools } from './tools';

export interface ToolCtx { scope: Scope; svc: IdeService; agentTerminals: Set<string> }
export interface ControlTool {
  name: (typeof CONTROL_TOOL_NAMES)[number];
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: ToolCtx): unknown | Promise<unknown>;
}

export class ControlDispatcher {
  private readonly tools: ControlTool[];
  private readonly byName: Map<string, ControlTool>;
  /** Terminals agents opened (the per-tree limit counts only these). */
  private readonly agentTerminals = new Set<string>();

  constructor(private readonly svc: IdeService, extra: ControlTool[] = [], private readonly log: (m: string) => void = console.error) {
    this.tools = [...buildSessionTools(), ...buildTerminalTools(), ...extra];
    this.byName = new Map(this.tools.map((t) => [t.name, t]));
  }

  /** Every tool's listing, for a client that cannot ask per caller (opencode's client MCP). */
  catalog(o: { team?: boolean } = {}): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    return this.tools.filter((t) => o.team !== false || !t.name.startsWith('team_')).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  /** What `tools/list` shows this caller (team tools only to team members; none to strangers). */
  list(callerSessionId: string, o: { team?: boolean } = {}): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    if (!this.svc.session(callerSessionId)) return [];
    const member = o.team !== false && !!this.svc.store().memberForSession(callerSessionId);
    return this.tools.filter((t) => member || !t.name.startsWith('team_')).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  async run(callerSessionId: string, tool: string, args: Record<string, unknown>, o: { team?: boolean } = {}): Promise<unknown> {
    const t = this.byName.get(tool);
    if (!t || (o.team === false && t.name.startsWith('team_'))) throw new ControlError(`Unknown tool "${tool}".`);
    const scope = resolveScope(this.svc.state(), callerSessionId);
    try {
      return await t.run(args && typeof args === 'object' ? args : {}, { scope, svc: this.svc, agentTerminals: this.agentTerminals });
    } catch (err) {
      if (err instanceof ControlError || (err as Error)?.name === 'TeamError' || (err as Error)?.name === 'IdeError') throw new ControlError((err as Error).message);
      this.log(`ide control: ${tool} failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      throw new ControlError('Yuri IDE could not complete that action.');
    }
  }
}
