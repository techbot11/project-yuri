// apps/daemon/src/ide/team/log.ts
//
// A task's coordination log: every routed message (brief, hires, questions, reports, gates, the user's
// notes) as one JSON line in ~/.yuri/ide/tasks/<taskId>.jsonl (0600, dir 0700). Kept after a task is
// deleted, like the reference. Appends are serialized per task; listeners hear each message at once.

import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { IdeTaskMessage } from '@yuri/shared-types';

const MAX_BODY = 8_000;
const MAX_ARTIFACTS = 40;
const TASK_ID_RE = /^k_[A-Za-z0-9_-]{4,40}$/;

export class TaskLog {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly dir: string, private readonly onMessage: (m: IdeTaskMessage) => void) {}

  append(input: Omit<IdeTaskMessage, 'id' | 'at'>): IdeTaskMessage {
    if (!TASK_ID_RE.test(input.taskId)) throw new Error(`Bad task id: ${input.taskId}`);
    const body = input.body.length > MAX_BODY ? `${input.body.slice(0, MAX_BODY)}\n… [truncated]` : input.body;
    const message: IdeTaskMessage = {
      id: randomBytes(6).toString('hex'), taskId: input.taskId, kind: input.kind,
      ...(input.from ? { from: input.from } : {}), ...(input.to ? { to: input.to } : {}),
      body, ...(input.artifacts?.length ? { artifacts: input.artifacts.slice(0, MAX_ARTIFACTS) } : {}), at: Date.now(),
    };
    try { this.onMessage(message); } catch (err) { console.error('[ide team] message listener failed', err); }
    const file = path.join(this.dir, `${input.taskId}.jsonl`);
    const next = (this.chains.get(input.taskId) ?? Promise.resolve()).then(async () => {
      try {
        await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
        await fsp.appendFile(file, `${JSON.stringify(message)}\n`, { encoding: 'utf8', mode: 0o600 });
      } catch (err) { console.error('[ide team] could not write the task log', err); }
    });
    this.chains.set(input.taskId, next);
    return message;
  }

  async read(taskId: string): Promise<IdeTaskMessage[]> {
    if (!TASK_ID_RE.test(taskId)) return [];
    await this.chains.get(taskId);
    let raw: string;
    try { raw = await fsp.readFile(path.join(this.dir, `${taskId}.jsonl`), 'utf8'); } catch { return []; }
    const out: IdeTaskMessage[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); if (m && typeof m.id === 'string') out.push(m); } catch { /* torn line */ }
    }
    return out;
  }

  async flush(): Promise<void> { await Promise.all(this.chains.values()); }
}
