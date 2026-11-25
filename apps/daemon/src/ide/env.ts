// apps/daemon/src/ide/env.ts
//
// The environment every IDE child (PTY shell, agent CLI, Agent SDK child) gets: the user's own, minus
// Yuri's secrets (daemon token, brain/endpoint bearers, Gemini keys), plus the session's own vars.
// AGENT_WATCH_SKIP stays on so the user's notch hooks don't raise a second card for IDE sessions.

export function ideChildEnv(base: NodeJS.ProcessEnv, own: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (k.startsWith('YURI_') && !k.startsWith('YURI_IDE_')) continue;
    if (k.startsWith('GEMINI_') || k === 'GOOGLE_API_KEY') continue;
    env[k] = v;
  }
  env.AGENT_WATCH_SKIP = '1';
  return { ...env, ...own };
}
