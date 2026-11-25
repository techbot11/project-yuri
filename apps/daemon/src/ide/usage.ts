// apps/daemon/src/ide/usage.ts
//
// Usage for the IDE's Usage view. Claude Code: tokens per model and per day, counted from its own transcripts
// (every assistant message's `usage`, once per message id + request id; Claude's `<synthetic>` replies skipped).
// No dollars for Claude: the transcripts carry none, and Yuri does not price models itself. Plan limits come
// from the session host (the Agent SDK's usage call — no model call). opencode: the tokens and cost its own
// messages report, for the IDE's opencode sessions only. None of this goes into Yuri's spend ledger, which
// gates HER work against her daily budget.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export interface TokenCounts { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; totalTokens: number }
export interface ClaudeUsage {
  totals: TokenCounts & { sessions: number };
  byModel: (TokenCounts & { model: string })[];
  daily: { date: string; totalTokens: number }[];
  firstAt: number | null;
  lastAt: number | null;
}
export interface UsageLimitWindow { label: string; usedPercent: number; resetsAt: string | null; detail?: string | null }
export interface UsageLimits { windows: UsageLimitWindow[]; note?: string }

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const blank = (): TokenCounts => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0 });

function transcripts(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
    }
  }
  return out;
}

export async function claudeUsage(home: string = os.homedir(), now = Date.now()): Promise<ClaudeUsage> {
  const byModel = new Map<string, TokenCounts>();
  const byDay = new Map<string, number>();
  const seen = new Set<string>();
  let sessions = 0;
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  for (const file of transcripts(path.join(home, '.claude', 'projects'))) {
    let contributed = false;
    await new Promise<void>((resolve) => {
      const stream = fs.createReadStream(file, { encoding: 'utf8' });
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!line.includes('"usage"')) return;
        let p: any;
        try { p = JSON.parse(line); } catch { return; }
        const msg = p?.message;
        const model = typeof msg?.model === 'string' ? msg.model : '';
        if (p?.type !== 'assistant' || !msg?.usage || !model || model === '<synthetic>') return;
        const key = `${msg.id ?? ''}:${p.requestId ?? ''}`;
        if (key !== ':') { if (seen.has(key)) return; seen.add(key); }
        const u = msg.usage;
        const c = { inputTokens: n(u.input_tokens), outputTokens: n(u.output_tokens), cacheReadTokens: n(u.cache_read_input_tokens), cacheCreationTokens: n(u.cache_creation_input_tokens) };
        const total = c.inputTokens + c.outputTokens + c.cacheReadTokens + c.cacheCreationTokens;
        if (!total) return;
        contributed = true;
        const acc = byModel.get(model) ?? blank();
        acc.inputTokens += c.inputTokens; acc.outputTokens += c.outputTokens; acc.cacheReadTokens += c.cacheReadTokens; acc.cacheCreationTokens += c.cacheCreationTokens; acc.totalTokens += total;
        byModel.set(model, acc);
        const t = typeof p.timestamp === 'string' ? Date.parse(p.timestamp) : NaN;
        if (!Number.isNaN(t)) {
          if (firstAt === null || t < firstAt) firstAt = t;
          if (lastAt === null || t > lastAt) lastAt = t;
          const day = new Date(t).toISOString().slice(0, 10);
          byDay.set(day, (byDay.get(day) ?? 0) + total);
        }
      });
      const done = () => { rl.removeAllListeners(); stream.destroy(); resolve(); };
      rl.on('close', done);
      rl.on('error', done);
      stream.on('error', done);
    });
    if (contributed) sessions++;
  }
  const models = [...byModel].map(([model, c]) => ({ model, ...c })).sort((a, b) => b.totalTokens - a.totalTokens);
  const totals = models.reduce((t, m) => ({
    inputTokens: t.inputTokens + m.inputTokens, outputTokens: t.outputTokens + m.outputTokens, cacheReadTokens: t.cacheReadTokens + m.cacheReadTokens,
    cacheCreationTokens: t.cacheCreationTokens + m.cacheCreationTokens, totalTokens: t.totalTokens + m.totalTokens, sessions: t.sessions,
  }), { ...blank(), sessions });
  const cutoff = new Date(now - 30 * 86_400_000).toISOString().slice(0, 10);
  const daily = [...byDay].filter(([d]) => d > cutoff).map(([date, totalTokens]) => ({ date, totalTokens })).sort((a, b) => a.date.localeCompare(b.date));
  return { totals, byModel: models, daily, firstAt, lastAt };
}

/** One opencode session's tokens and cost, as its own assistant messages report them. */
export function opencodeMessagesUsage(messages: unknown[]): { tokens: number; costUsd: number | null } {
  let tokens = 0;
  let cost = 0;
  let anyCost = false;
  for (const m of messages) {
    const info: any = (m as any)?.info ?? m;
    if (info?.role !== 'assistant') continue;
    const t = info.tokens ?? {};
    tokens += n(t.input) + n(t.output) + n(t.reasoning) + n(t.cache?.read) + n(t.cache?.write);
    if (typeof info.cost === 'number' && Number.isFinite(info.cost)) { cost += info.cost; anyCost = true; }
  }
  return { tokens, costUsd: anyCost ? cost : null };
}

const PLAN_NAMES: Record<string, string> = { pro: 'Pro', max: 'Max', team: 'Team', enterprise: 'Enterprise' };

/** The Agent SDK's rate-limit report → gauge rows (the shapes of its experimental usage call). */
export function limitsFromSdk(usage: any): UsageLimits | null {
  if (!usage?.rate_limits_available || !usage.rate_limits) return null;
  const r = usage.rate_limits;
  const row = (label: string, w: any): UsageLimitWindow | null => {
    if (!w || typeof w.utilization !== 'number') return null;
    const reset = typeof w.resets_at === 'string' && !Number.isNaN(Date.parse(w.resets_at)) ? new Date(w.resets_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : null;
    return { label, usedPercent: Math.min(100, Math.max(0, Math.round(w.utilization))), resetsAt: reset };
  };
  const scoped = Array.isArray(r.model_scoped) && r.model_scoped.length
    ? r.model_scoped.map((m: any) => row(`Current week (${String(m.display_name ?? 'model')})`, m))
    : [row('Current week (Opus)', r.seven_day_opus), row('Current week (Sonnet)', r.seven_day_sonnet)];
  const windows = [row('Current session', r.five_hour), row('Current week (all models)', r.seven_day), ...scoped].filter((w): w is UsageLimitWindow => !!w);
  const extra = r.extra_usage;
  if (extra?.is_enabled && typeof extra.utilization === 'number') {
    const money = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: typeof extra.currency === 'string' ? extra.currency : 'USD' });
    windows.push({
      label: 'Extra usage', usedPercent: Math.min(100, Math.max(0, Math.round(extra.utilization))), resetsAt: null,
      detail: typeof extra.used_credits === 'number' && typeof extra.monthly_limit === 'number' ? `${money(extra.used_credits)} of ${money(extra.monthly_limit)} this month` : null,
    });
  }
  if (!windows.length) return null;
  const plan = typeof usage.subscription_type === 'string' ? PLAN_NAMES[usage.subscription_type] ?? usage.subscription_type : null;
  return { windows, ...(plan ? { note: `${plan} plan` } : {}) };
}

/** opencode's plan limits (`experimental.usage.limits` on the user's service): the OpenCode Go allowance and Console budgets. */
const isObjLike = (v: unknown): boolean => !!v && typeof v === 'object';

export function opencodeLimitsFrom(res: any): (UsageLimits & { usageURL: string | null }) | null {
  const d = res?.data;
  if (!d || typeof d !== 'object') return null;
  const when = (t: unknown): string | null => {
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) return null;
    return new Date(n < 1e12 ? n * 1000 : n).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  const pct = (v: unknown) => Math.min(100, Math.max(0, Math.round(Number(v) || 0)));
  const windows: UsageLimitWindow[] = [];
  for (const [k, label] of [['rolling', 'Go · rolling'], ['weekly', 'Go · weekly'], ['monthly', 'Go · monthly']] as const) {
    const m = d.go?.[k];
    if (!m || typeof m.percent !== 'number') continue;
    windows.push({ label, usedPercent: pct(m.percent), resetsAt: when(m.resetsAt), ...(m.limited ? { detail: 'Limited until it resets' } : {}) });
  }
  const usd = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  for (const b of Array.isArray(d.budgets) ? d.budgets : []) {
    const limit = Number(b?.limit); const spent = Number(b?.spent);
    if (!(limit > 0) || !Number.isFinite(spent)) continue;
    windows.push({ label: `Monthly budget${b.shared ? ' (shared)' : ''}`, usedPercent: pct((spent / limit) * 100), resetsAt: when(b.resetsAt), detail: `${usd(spent)} of ${usd(limit)}` });
  }
  const name = typeof d.workspace?.name === 'string' && d.workspace.name.trim() ? d.workspace.name.trim().slice(0, 60) : null;
  const url = typeof d.workspace?.usageURL === 'string' && /^https:\/\//.test(d.workspace.usageURL) ? d.workspace.usageURL.slice(0, 300) : null;
  if (!windows.length && !isObjLike(d.workspace)) return null;
  const note = [name ? `${name} workspace` : null, windows.length ? null : 'no OpenCode Go plan or budgets'].filter(Boolean).join(' · ');
  return { windows, ...(note ? { note } : {}), usageURL: url };
}
