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
      state: asks.length || st?.awaitingInput ? 'asks' : st?.working ? 'working' : 'idle',
      ...(st?.tool ? { activity: st.tool } : {}),
      pending: asks,
      startedAt: s.createdAt,
      updatedAt: Math.max(st?.lastEventAt ?? 0, s.lastActiveAt ?? 0, s.createdAt),
      ...(s.resumeId ? { sessionId: s.resumeId } : {}),
    });
  }
  return rows;
}
