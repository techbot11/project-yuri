// What the daemon can learn about another process: who listens on a port, and one variable of
// its environment. Used to prove a process is one Yuri started before she stops it.

import { execFileSync } from 'node:child_process';

/** One variable of a process's env; null when absent, undefined when ps could not read it. */
export function envVar(pid: number, name: string): string | null | undefined {
  let out: string;
  try {
    // The environment can hold secrets (a server password): parse in memory, never log it.
    out = execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 3000 });
  } catch {
    // ps exits 1 for a pid that is gone, which callers tell apart with isAlive.
    return undefined;
  }
  return new RegExp(`(?:^|\\s)${name}=(\\S+)`).exec(out)?.[1] ?? null;
}

/** The pid listening on 127.0.0.1:<port>, or null when nothing does. */
export function listenerPid(port: number): number | null {
  try {
    const out = execFileSync('lsof', ['-t', '-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', timeout: 3000 });
    const pid = Number(out.split('\n').map((l) => l.trim()).find(Boolean));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null; // lsof exits 1 when nothing matches
  }
}
