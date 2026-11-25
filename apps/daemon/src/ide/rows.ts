// apps/daemon/src/ide/rows.ts
//
// Yuri IDE's agent sessions as notch rows, so the notch lists them and AgentForward records them in
// Yuri's awareness timeline like any other agent session. Plain terminals are not agents: left out.

import os from 'node:os';
import type { NotchSession, PendingRequest } from '@yuri/agent-watch';
import type { IdeApprovalRequest, IdeSessionStatus, IdeState } from '@yuri/shared-types';

const tildify = (p: string) => (p.startsWith(os.homedir()) ? `~${p.slice(os.homedir().length)}` : p);

export function ideRows(state: IdeState, status: Record<string, IdeSessionStatus>, pending: IdeApprovalRequest[]): NotchSession[] {
  const rows: NotchSession[] = [];
  // A team gate waiting on the user marks the task's lead (and the member asking) as needing you.
  const gated = new Set<string>();
  for (const g of state.taskGates ?? []) {
    if (g.decision) continue;
    const lead = state.tasks?.find((t) => t.id === g.taskId)?.leadSessionId;
    if (lead) gated.add(lead);
    const asker = state.taskMembers?.find((m) => m.id === g.memberId)?.sessionId;
    if (asker) gated.add(asker);
  }
  for (const s of state.sessions) {
    if (s.archivedAt !== null || s.adapterId === 'plain') continue;
    const st = status[s.id];
    const asks: PendingRequest[] = pending.filter((p) => p.sessionId === s.id).map((p) => ({
      id: p.id, kind: p.kind === 'tool' ? 'approval' : 'question', title: p.title,
      ...(p.detail ? { detail: p.detail } : {}), choices: [], askedAt: p.createdAt,
    }));
    rows.push({
      id: `ide:${s.id}`,
      agent: s.adapterId,
      source: 'ide',
      name: s.name,
      folder: tildify(s.cwd),
      cwd: s.cwd,
      where: 'Yuri IDE',
      state: asks.length || st?.awaitingInput || gated.has(s.id) ? 'asks' : st?.working ? 'working' : 'idle',
      ...(st?.tool ? { activity: st.tool } : {}),
      pending: asks,
      startedAt: s.createdAt,
      updatedAt: Math.max(st?.lastEventAt ?? 0, s.lastActiveAt ?? 0, s.createdAt),
      ...(s.resumeId ? { sessionId: s.resumeId } : {}),
    });
  }
  return rows;
}
