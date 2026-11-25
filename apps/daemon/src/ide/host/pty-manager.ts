// apps/daemon/src/ide/host/pty-manager.ts
//
// Every IDE terminal (agent TUIs and plain shells) as a node-pty process inside the session host, with
// a capped replay buffer so a reconnecting daemon/UI can redraw the screen, and draft-aware prompt
// injection (see draft.ts). Stopping signals the whole process group: agents spawn children.

import fs from 'node:fs';
import path from 'node:path';
import type { HostEvent } from './protocol';
import { EMPTY_DRAFT, applyInput, eraseSequence, type Draft } from './draft';

export const REPLAY_MAX = 1_048_576;
const KILL_GRACE_MS = 2_000;
const SUBMIT_DELAY_MS = 150;
const DRAFT_POLL_MS = 250;

export interface PtyLike {
  pid: number;
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(d: string): void;
  resize(c: number, r: number): void;
  kill(sig?: string): void;
}
export type PtySpawn = (file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }) => PtyLike;
/** What delivery needs from the status projection (events.ts StatusProjection). */
export interface DeliveryStatus {
  snapshot(sessionId: string): { working: boolean; awaitingInput: boolean; lastEventAt?: number };
  atMenu(sessionId: string): boolean;
  waitForEvent(sessionId: string, timeoutMs: number): Promise<void>;
}
export interface DeliveryTiming { readyMs: number; settleMs: number; pollMs: number; maxWaitMs: number }
const DELIVERY: DeliveryTiming = { readyMs: 20_000, settleMs: 600, pollMs: 400, maxWaitMs: 120_000 };

export interface PtyStartSpec { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }

interface Runtime {
  pty: PtyLike;
  buffer: string;
  draft: Draft;
  injecting: boolean;
  heldInput: string;
  chain: Promise<void>;
  killTimer: NodeJS.Timeout | null;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function defaultKillGroup(pid: number, sig: NodeJS.Signals): boolean {
  try { process.kill(-pid, sig); return true; } catch { return false; }
}

export class PtyManager {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly deliveries = new Map<string, Promise<void>>();
  private readonly killGroup: (pid: number, sig: NodeJS.Signals) => boolean;

  constructor(private readonly deps: { spawn: PtySpawn; emit: (e: HostEvent) => void; killGroup?: (pid: number, sig: NodeJS.Signals) => boolean }) {
    this.killGroup = deps.killGroup ?? defaultKillGroup;
  }

  start(sessionId: string, spec: PtyStartSpec): void {
    if (this.runtimes.has(sessionId)) return;
    const pty = this.deps.spawn(spec.file, spec.args, { cwd: spec.cwd, env: spec.env, cols: spec.cols, rows: spec.rows });
    const rt: Runtime = { pty, buffer: '', draft: EMPTY_DRAFT, injecting: false, heldInput: '', chain: Promise.resolve(), killTimer: null };
    this.runtimes.set(sessionId, rt);
    pty.onData((data) => {
      rt.buffer += data;
      if (rt.buffer.length > REPLAY_MAX) rt.buffer = rt.buffer.slice(rt.buffer.length - REPLAY_MAX);
      this.deps.emit({ event: 'pty_data', sessionId, data });
    });
    pty.onExit(({ exitCode }) => {
      if (rt.killTimer) clearTimeout(rt.killTimer);
      if (this.runtimes.get(sessionId) === rt) this.runtimes.delete(sessionId);
      this.deps.emit({ event: 'pty_exit', sessionId, code: exitCode });
    });
  }

  /** Keystrokes from the user; held while a prompt is being typed in so the two don't interleave. */
  input(sessionId: string, data: string): void {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return;
    if (rt.injecting) { rt.heldInput += data; return; }
    rt.draft = applyInput(rt.draft, data);
    rt.pty.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const rt = this.runtimes.get(sessionId);
    if (!rt || cols < 1 || rows < 1) return;
    try { rt.pty.resize(Math.floor(cols), Math.floor(rows)); } catch { /* exited between checks */ }
  }

  /** Type `text` in and press Enter, around whatever the user had half-typed. Serialised per session. */
  submitPrompt(sessionId: string, text: string): Promise<void> {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return Promise.resolve();
    rt.chain = rt.chain.then(() => this.deliver(sessionId, rt, text)).catch(() => { /* a dead pty ends the chain quietly */ });
    return rt.chain;
  }

  private async deliver(sessionId: string, rt: Runtime, text: string): Promise<void> {
    const alive = () => this.runtimes.get(sessionId) === rt;
    while (alive() && !rt.draft.known) await sleep(DRAFT_POLL_MS);
    if (!alive()) return;
    const draft = rt.draft;
    rt.injecting = true;
    try {
      if (draft.text) {
        rt.pty.write(eraseSequence(draft));
        await sleep(SUBMIT_DELAY_MS);
        if (!alive()) return;
      }
      rt.pty.write(text);
      await sleep(SUBMIT_DELAY_MS);
      if (!alive()) return;
      rt.pty.write('\r');
      if (draft.text) {
        await sleep(SUBMIT_DELAY_MS);
        if (!alive()) return;
        rt.pty.write(draft.text);
      }
    } finally {
      rt.injecting = false;
      const held = rt.heldInput;
      rt.heldInput = '';
      if (held) this.input(sessionId, held);
    }
  }

  /**
   * Team-message delivery, in order per session. `first`: once the agent's first hook event says it is up (or
   * after `readyMs`), plus a settle pause. `settled`: once its turn has ended, or after `maxWaitMs` of work
   * (Claude queues typed input) — but never while a permission menu is on screen, where text would pick an
   * option; that waits as long as the menu stays.
   */
  deliverMessage(sessionId: string, text: string, mode: 'first' | 'settled', st: DeliveryStatus, t: DeliveryTiming = DELIVERY): Promise<void> {
    const run = async () => {
      const alive = () => this.runtimes.has(sessionId);
      if (!alive()) return;
      if (mode === 'first') {
        await st.waitForEvent(sessionId, t.readyMs);
        // Claude asks whether to trust a new folder before it starts (no hook runs until then). Typed text and its
        // Enter would answer that prompt ("No, exit" is the default), so wait for the user to answer it.
        if (!st.snapshot(sessionId).lastEventAt && trustPromptShown(this.replay(sessionId))) {
          this.deps.emit({ event: 'status', sessionId, status: { working: false, awaitingInput: true, tool: null, lastEventAt: Date.now() } });
          while (alive() && !st.snapshot(sessionId).lastEventAt) await sleep(t.pollMs);
          if (!alive()) return;
        }
        await sleep(t.settleMs);
      } else {
        const deadline = Date.now() + t.maxWaitMs;
        for (;;) {
          if (!alive()) return;
          const s = st.snapshot(sessionId);
          if (st.atMenu(sessionId)) { await sleep(t.pollMs); continue; }
          if (!s.working || Date.now() >= deadline) break;
          await sleep(t.pollMs);
        }
      }
      if (alive()) await this.submitPrompt(sessionId, text);
    };
    const next = (this.deliveries.get(sessionId) ?? Promise.resolve()).then(run).catch(() => { /* a dead pty ends it quietly */ });
    this.deliveries.set(sessionId, next);
    return next;
  }

  /** SIGTERM to the group now, SIGKILL after the grace period if it is still running. */
  stop(sessionId: string): void {
    const rt = this.runtimes.get(sessionId);
    if (!rt || rt.killTimer) return;
    if (!this.killGroup(rt.pty.pid, 'SIGTERM')) { try { rt.pty.kill('SIGTERM'); } catch { /* gone */ } }
    rt.killTimer = setTimeout(() => {
      if (this.runtimes.get(sessionId) !== rt) return;
      if (!this.killGroup(rt.pty.pid, 'SIGKILL')) { try { rt.pty.kill('SIGKILL'); } catch { /* gone */ } }
    }, KILL_GRACE_MS);
    rt.killTimer.unref?.();
  }

  stopAll(): void { for (const id of [...this.runtimes.keys()]) this.stop(id); }

  replay(sessionId: string): string { return this.runtimes.get(sessionId)?.buffer ?? ''; }

  live(): string[] { return [...this.runtimes.keys()]; }
}

/** True when Claude Code's folder-trust question is in the newest screen output (ANSI stripped). */
export function trustPromptShown(buffer: string): boolean {
  const tail = buffer.slice(-6000).replace(/\x1b(\[[0-9;?]*[A-Za-z]|\][^\x07]*\x07|[78])/g, '').replace(/\s+/g, '');
  return /trustthisfolder|projectyoucreatedoroneyoutrust|doyoutrustthefiles/i.test(tail);
}

/**
 * node-pty's spawn-helper is installed without its execute bit; macOS PTY spawns then fail with
 * "posix_spawnp failed". Fixed once at host start (the packaged copy is fixed by staging).
 */
export function ensureSpawnHelperExecutable(ptyMain: string): void {
  try {
    const helper = path.join(path.dirname(ptyMain), '..', 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
    const mode = fs.statSync(helper).mode;
    if ((mode & 0o111) === 0) fs.chmodSync(helper, 0o755);
  } catch { /* no prebuild layout (built from source): nothing to fix */ }
}
