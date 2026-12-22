// apps/daemon/src/connectors/plugin-routes.ts
//
// The `yuri` opencode plugin's calls into the daemon (`POST /plugin/<method>` on the loopback
// endpoint, its own bearer). Each method answers `{value}` or `{error}`; the plugin shows the
// error text to the model verbatim, so refusals are written for the model to read. No model
// call here (CLAUDE.md §6): memory reads use recall's embedding at most.

import { WORKER_NAMES, isWorker, type Worker } from '../brain/workers';
import type { RoutineGrants } from '../routines/grants';
import { noteAutoApprovedPermission, routineGrantForPermission } from '../routines/auto-approve';
import { callReachTool, type ReachDeps } from './reach-tools';
import type { ActivityLog } from '../activity-log';
import type { BrainRun } from '../brain/runs';
import type { BrainConsumer } from './hub';
import type { Specialist } from '@yuri/shared-types';
import type { JudgeOutcome } from '../specialists/judge';
import { matchSpecialistName, rosterBlock } from '../specialists/roster';

export interface PluginRouteDeps {
  brief(sessionID: string): Promise<string>;
  recall(q: string): Promise<string>;
  /** Awareness rows for a time range (awareness/what-happened.ts); local DB only, no model call. */
  whatHappened?(sessionID: string, range: { at?: string; from?: string; to?: string; query?: string }): Promise<string>;
  /** yuri_learn: one lesson in her own words (lessons/*). */
  learn?(sessionID: string, text: string): Promise<string>;
  /** yuri_self_edit: a section of her own playbook.md (lessons/self-edit.ts). */
  selfEdit?(sessionID: string, edit: { file: string; section: string; content: string }): Promise<string>;
  remember(sessionID: string, i: { content: string; type: string }): Promise<string>;
  person(name: string): Promise<string>;
  notesSearch(q: string): Promise<string>;
  noteRead(p: string): Promise<string>;
  noteUpdate(sessionID: string, p: string, bullets: string[]): Promise<string>;
  notify(sessionID: string, m: string): Promise<string>;
  /** `signal` aborts when the plugin hangs up (its turn was cancelled). */
  ask(sessionID: string, q: string, signal?: AbortSignal, options?: string[]): Promise<string>;
  delegate(sessionID: string, worker: Worker | undefined, task: string, directory?: string, signal?: AbortSignal, specialist?: string): Promise<string | { jobId: string; text: string }>;
  /** `commands`: the shell tool inputs the plugin captured for this ask (the whole line and its folder); empty when it has none. */
  grantCheck(sessionID: string, action: string, resources: string[], commands?: RawShellCommand[]): Promise<{ allow: boolean }>;
  specialistCreate?(sessionID: string, input: unknown, reason: string): Promise<string>;
  specialistUpdate?(sessionID: string, id: string | undefined, name: string | undefined, patch: unknown, reason: string): Promise<string>;
  specialistRetire?(sessionID: string, idOrName: string, reason: string): Promise<string>;
}

/** The shell tool's own input for an ask: opencode's `resources` leave out `cd`, `VAR=x`, `export …` and the tool's `workdir`. */
export interface RawShellCommand { command: string; workdir?: string }

/** What a delegated job's end becomes for the model. A job still running at the wait cap is a normal
 *  value, never an error: an error invites a retry, and a retry starts the same job twice. */
export function delegateOutcome(r: { ok: boolean; running?: boolean; text: string; jobId: string }): string {
  if (r.running) {
    return `The job (${r.jobId}) is still running. Do not start it again; its result will be announced to the user when it finishes. Carry on without it.`;
  }
  if (!r.ok) throw new PluginError(r.text);
  return r.text;
}

const ONLY_THINKS = 'Only Yuri\'s own thinking can change her lessons or playbook — not a job, routine, roll-up or specialist run.';

/** A refusal or failure meant for the model: its message is returned as `{error}` unchanged. */
export class PluginError extends Error {}

class BadRequest extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export async function handlePluginCall(
  method: string, body: unknown, deps: PluginRouteDeps, signal?: AbortSignal,
): Promise<{ status: number; json: unknown }> {
  const b = isObject(body) ? body : {};
  const opt = (k: string): string => (typeof b[k] === 'string' ? (b[k] as string).trim() : '');
  const need = (k: string): string => {
    const v = opt(k);
    if (!v) throw new BadRequest(`"${k}" is required.`);
    return v;
  };
  const ok = (value: unknown) => ({ status: 200, json: { value } });
  try {
    switch (method) {
      case 'brief': return ok(await deps.brief(need('sessionID')));
      case 'recall': return ok(await deps.recall(need('query')));
      case 'learn': {
        if (!deps.learn) throw new PluginError('Learning is not available here.');
        return ok(await deps.learn(need('sessionID'), need('text')));
      }
      case 'self_edit': {
        if (!deps.selfEdit) throw new PluginError('Editing the playbook is not available here.');
        return ok(await deps.selfEdit(need('sessionID'), { file: need('file'), section: need('section'), content: need('content') }));
      }
      case 'what_happened': {
        if (!deps.whatHappened) throw new PluginError('Awareness is not available here.');
        const pick = (k: string) => opt(k) || undefined;
        return ok(await deps.whatHappened(need('sessionID'), { at: pick('at'), from: pick('from'), to: pick('to'), query: pick('query') }));
      }
      case 'remember': return ok(await deps.remember(need('sessionID'), { content: need('content'), type: need('type') }));
      case 'person': return ok(await deps.person(need('name')));
      case 'notes.search': return ok(await deps.notesSearch(need('query')));
      case 'note.read': return ok(await deps.noteRead(need('path')));
      case 'note.update': {
        const bullets = Array.isArray(b.bullets) ? b.bullets.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
        if (!bullets.length) throw new BadRequest('"bullets" needs at least one line.');
        return ok(await deps.noteUpdate(need('sessionID'), need('path'), bullets));
      }
      case 'notify': return ok(await deps.notify(need('sessionID'), need('message')));
      case 'ask': {
        // Choices are offered only by CLI-brain runs' yuri_ask_user; the opencode plugin sends none.
        const options = Array.isArray(b.options) ? b.options.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
        const [sessionID, question] = [need('sessionID'), need('question')];
        return ok(await (options.length ? deps.ask(sessionID, question, signal, options) : deps.ask(sessionID, question, signal)));
      }
      case 'delegate': {
        const specialist = opt('specialist') || undefined;
        const rawWorker = opt('worker');
        const worker = rawWorker && isWorker(rawWorker) ? rawWorker : undefined;
        if (!specialist && !worker) {
          if (rawWorker) throw new BadRequest('"worker" must be claude or antigravity.');
          throw new BadRequest('Either "worker" or "specialist" is required.');
        }
        const directory = opt('directory');
        return ok(await deps.delegate(need('sessionID'), worker, need('task'), directory || undefined, signal, specialist));
      }
      case 'grant.check': {
        const resources = Array.isArray(b.resources) ? b.resources.filter((x): x is string => typeof x === 'string') : [];
        const commands = (Array.isArray(b.commands) ? b.commands : []).flatMap((c): RawShellCommand[] => (isObject(c) && typeof c.command === 'string' && c.command
          ? [{ command: c.command, ...(typeof c.workdir === 'string' && c.workdir ? { workdir: c.workdir } : {}) }] : []));
        return ok(await deps.grantCheck(need('sessionID'), need('action'), resources, commands));
      }
      case 'specialist.create': {
        if (!deps.specialistCreate) throw new PluginError('Specialist management is not available here.');
        const sid = need('sessionID');
        const reason = opt('reason') || 'created by thinker';
        return ok(await deps.specialistCreate(sid, b, reason));
      }
      case 'specialist.update': {
        if (!deps.specialistUpdate) throw new PluginError('Specialist management is not available here.');
        const sid = need('sessionID');
        const id = opt('id') || undefined;
        const name = opt('name') || undefined;
        const reason = opt('reason') || 'updated by thinker';
        return ok(await deps.specialistUpdate(sid, id, name, b, reason));
      }
      case 'specialist.retire': {
        if (!deps.specialistRetire) throw new PluginError('Specialist management is not available here.');
        const sid = need('sessionID');
        const id = need('id');
        const reason = opt('reason') || 'retired by thinker';
        return ok(await deps.specialistRetire(sid, id, reason));
      }
      default:
        return { status: 404, json: { error: `Unknown Yuri method "${method}".` } };
    }
  } catch (err) {
    if (err instanceof BadRequest) return { status: 400, json: { error: err.message } };
    if (err instanceof PluginError) return { status: 422, json: { error: err.message } };
    const detail = err instanceof Error ? err.message : String(err);
    return { status: 500, json: { error: `Yuri could not do that: ${detail}`.slice(0, 300) } };
  }
}

/** A note source's answer: the text, or a refusal for the model (never a magic text prefix: a note may start with "Error: "). */
export type NoteResult = string | { error: string };

/** What createPluginDeps builds the methods from; the daemon passes its stores and services. */
export interface PluginSources {
  /** recall.ts gatherContext: preferences, relevant memories and past messages for a query. */
  context(query: string): Promise<string>;
  /** The session's directory and title, or null when unknown. */
  sessionInfo(sessionID: string): Promise<{ directory?: string; title?: string } | null>;
  /** ProjectHooks.briefFor: the project memory of the folder (the active project when undefined). */
  projectBrief(dir: string | undefined, task: string): Promise<string | undefined>;
  userName(): string | undefined;
  /** Connected platform context; included in the plugin brief only with harness enabled. */
  connectorsContext?(): string;
  harnessEnabled?(): boolean;
  /** The "Around you" block (awareness/context-block.ts), fresh per call; think briefs only. */
  aroundYou?(): string;
  /** The "What I've learned" block (lessons/lessons-block.ts); every brief but a roll-up's. */
  lessons?(): string;
  /** yuri_what_happened: the formatted awareness lines for a range, or a refusal for the model. */
  whatHappened?(range: { at?: string; from?: string; to?: string; query?: string }): Promise<string>;
  /** yuri_learn: record one lesson (source 'spoken'); the answer is for the model. */
  learn?(text: string): Promise<string>;
  /** yuri_self_edit: applySelfEdit over her playbook; the answer is for the model. */
  selfEdit?(edit: { file: string; section: string; content: string }): Promise<string>;
  /** agents/save-memory.ts saveMemoryFor (schedule guard + embedding). */
  saveMemory(content: string, key: string, type: string): Promise<{ ok: true; memory: unknown } | { ok: false; error: string }>;
  person(name: string): string;
  searchNotes(query: string): Promise<NoteResult>;
  readNote(path: string): NoteResult;
  updateNote(path: string, bullets: string[]): NoteResult;
  /** The reach path (ask queue, notify, ReachLimiter) the user's own agents use. */
  reach: ReachDeps;
  sessionWorkers(sessionID: string): Promise<Worker[]>;
  /** The session's metadata.yuri.kind ('think', 'job', 'summary', …), or undefined when not hers / unknown. */
  sessionKind(sessionID: string): Promise<string | undefined>;
  /** Whether the session is itself a specialist run (metadata.yuri.specialistId). */
  sessionSpecialistId?(sessionID: string): Promise<string | undefined>;
  judge?(sessionID: string, action: string, resources: string[], raw?: RawShellCommand): Promise<JudgeOutcome | null>;
  /** Enabled roster for Yuri's think brief and delegated specialists. */
  specialists?(): Specialist[];
  runSpecialist?(
    sessionID: string, specialist: Specialist, task: string, directory?: string, signal?: AbortSignal,
  ): Promise<{ jobId: string; text: string }>;
  /** Runs an allowed delegation and resolves with the worker's result. */
  runDelegate(sessionID: string, worker: Worker, task: string, directory?: string, signal?: AbortSignal): Promise<string>;
  specialistTools?: {
    create(input: unknown, reason: string): Promise<{ success: boolean; result?: unknown; error?: string }>;
    update(id: string | undefined, name: string | undefined, patch: unknown, reason: string): Promise<{ success: boolean; result?: unknown; error?: string }>;
    retire(idOrName: string, reason: string): Promise<{ success: boolean; result?: unknown; error?: string }>;
  };
  grants: Pick<RoutineGrants, 'forSession'>;
  record: ActivityLog['record'];
}

/** The consumer the plugin's reach calls count against (one ReachLimiter bucket for Yuri's opencode). */
const CONSUMER = 'opencode';
/** The context hook asks before every model step; a short cache keeps that to one recall per minute. */
const BRIEF_TTL_MS = 60_000;
const BRIEF_CACHE_MAX = 50;
const MAX_CONTENT = 2000;
/** opencode may evaluate one ask more than once; the same action+target for the same run within this window is one approval. */
const GRANT_DEDUPE_MS = 5_000;
/** A note source's `{error}` is a refusal (422 {error}); text is the value, whatever it starts with. */
function refusal(r: NoteResult): string {
  if (typeof r !== 'string') throw new PluginError(r.error);
  return r;
}

/** What a summary session is told when it reaches for anything but its one answer. */
const SUMMARY_REFUSAL = 'This is a summary session: it only writes the summary of the text it was given. Answer with the summary.';

/** Named workers are only allowed by the session tag; without this line opencode does the work itself. */
function workersLine(workers: Worker[]): string {
  if (!workers.length) return '';
  const names = workers.map((w) => WORKER_NAMES[w]).join(' or ');
  return `If the user asked you to use ${names} for part of this task, hand that part to it with the yuri_delegate tool instead of doing it yourself.`;
}

/** What CLI-brain runs add to the sources; without them a run's question or delegation is refused. */
export interface BrainRunSources {
  /** A run's `yuri_ask_user`: Yuri's own question card (RunQuestions), never the ReachLimiter path. */
  askUser?(run: BrainRun, question: string, options: string[] | undefined, signal?: AbortSignal): Promise<string>;
  /** Runs an allowed delegation for a run and resolves with the worker's result. */
  delegateForRun?(run: BrainRun, worker: Worker, task: string, directory?: string, signal?: AbortSignal): Promise<string>;
}

/**
 * One handler table, two kinds of caller. `opencode` serves /plugin/* (her opencode sessions, each
 * named by the sessionID in the body). `forRun` serves the same methods as the `yuri_*` MCP tools
 * of one CLI-brain run, known only by its bearer: the sessionID argument is ignored there, and
 * the run (kind, workers, folder) answers every question the opencode path asks of the session.
 */
export interface PluginHandlers {
  opencode: PluginRouteDeps;
  forRun(run: BrainRun): PluginRouteDeps;
}

/** Who a call is from, as each method needs it. */
interface Caller {
  /** Brief cache key. */
  key(sessionID: string): string;
  /** Provenance on saved memories, e.g. "opencode", "Claude Code". */
  via: string;
  /** The ReachLimiter bucket and label of its notifications. */
  reachAs: string;
  info(sessionID: string): Promise<{ directory?: string; title?: string } | null>;
  isSummary(sessionID: string): Promise<boolean>;
  /** A think (not a job, routine, study or roll-up): only a think gets the around-you block. */
  isThink(sessionID: string): Promise<boolean>;
  isSpecialistRun(sessionID: string): Promise<boolean>;
  workers(sessionID: string): Promise<Worker[]>;
  ask(sessionID: string, q: string, options: string[] | undefined, signal?: AbortSignal): Promise<string>;
  delegate(sessionID: string, worker: Worker | undefined, task: string, directory?: string, signal?: AbortSignal, specialist?: string): Promise<string | { jobId: string; text: string }>;
  /** The session a routine grant is looked up by. */
  grantSession(sessionID: string): string;
}

/** How a run's memories are tagged, as `(via opencode)` tags hers. */
const RUN_VIA: Record<string, string> = { claude: 'Claude Code', agy: 'Antigravity' };

/** The endpoint consumer of a CLI-brain run: `Yuri (claude)`, `Yuri (agy)`. */
export const brainConsumerFor = (run: Pick<BrainRun, 'agent'>): BrainConsumer => `Yuri (${run.agent as 'claude' | 'agy'})`;

export function pluginHandlers(src: PluginSources & BrainRunSources, now: () => number = Date.now): PluginHandlers {
  const briefs = new Map<string, { at: number; text: string }>();
  // `<runId>\0<action>` → when it was last recorded.
  const recentGrants = new Map<string, number>();

  const reach = async (who: string, tool: 'yuri_notify' | 'yuri_ask_user', args: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
    const r = await callReachTool(tool, args, who, src.reach, signal);
    if (r.isError) throw new PluginError(r.text);
    return r.text;
  };

  const opencodeCaller: Caller = {
    key: (sid) => sid,
    via: CONSUMER,
    reachAs: CONSUMER,
    info: (sid) => src.sessionInfo(sid),
    // A roll-up session must never write, ask, notify or delegate, even if v2's rule order let a
    // tool through its deny-only permissions. Her summary sessions are always in the brain's
    // in-memory set, so a failed lookup is not one of them.
    isSummary: async (sid) => (await src.sessionKind(sid).catch(() => undefined)) === 'summary',
    // A specialist session is never her own thinking, whatever kind it carries.
    isThink: async (sid) => (await src.sessionKind(sid).catch(() => undefined)) === 'think'
      && !(await src.sessionSpecialistId?.(sid).catch(() => undefined)),
    isSpecialistRun: async (sid) => !!(await src.sessionSpecialistId?.(sid).catch(() => undefined)),
    // Only a worker the user named for this task (tagged on the session when it was made).
    workers: (sid) => src.sessionWorkers(sid),
    ask: (_sid, q, _options, signal) => reach(CONSUMER, 'yuri_ask_user', { question: q }, signal),
    delegate: (sid, worker, task, directory, signal, specialist) => {
      if (specialist) {
        if (!src.specialists || !src.runSpecialist) throw new PluginError('Specialist delegation is not available here.');
        const selected = matchSpecialistName(specialist, src.specialists().filter((item) => item.enabled));
        if (!selected) throw new PluginError(`I don't have a specialist called ${specialist.replace(/^the\s+/i, '').trim()}.`);
        return src.runSpecialist(sid, selected, task, directory, signal);
      }
      if (!worker) throw new PluginError('A worker or specialist is required.');
      return src.runDelegate(sid, worker, task, directory, signal);
    },
    grantSession: (sid) => sid,
  };

  const runCaller = (run: BrainRun): Caller => ({
    key: () => `brain:${run.id}`,
    via: RUN_VIA[run.agent] ?? run.agent,
    reachAs: brainConsumerFor(run),
    info: async () => ({ directory: run.cwd, title: run.title }),
    isSummary: async () => run.kind === 'summary',
    isThink: async () => run.kind === 'think' && !run.specialistId,
    isSpecialistRun: async () => !!run.specialistId,
    workers: async () => run.workers,
    ask: async (_sid, q, options, signal) => {
      if (!src.askUser) throw new PluginError('Questions to the user are not available here; carry on without asking.');
      return src.askUser(run, q, options, signal);
    },
    delegate: async (_sid, worker, task, directory, signal, specialist) => {
      if (specialist) {
        if (!src.specialists || !src.runSpecialist) throw new PluginError('Specialist delegation is not available here.');
        const selected = matchSpecialistName(specialist, src.specialists().filter((item) => item.enabled));
        if (!selected) throw new PluginError(`I don't have a specialist called ${specialist.replace(/^the\s+/i, '').trim()}.`);
        return src.runSpecialist(run.sessionId || `brain_${run.id}`, selected, task, directory, signal);
      }
      if (!worker) throw new PluginError('A worker or specialist is required.');
      if (!src.delegateForRun) throw new PluginError('Delegation is not available here; do the work yourself.');
      return src.delegateForRun(run, worker, task, directory, signal);
    },
    // Read when asked: an agent may report its session after the run started.
    grantSession: () => run.sessionId ?? '',
  });

  const methods = (c: Caller): PluginRouteDeps => {
    const refuseSummary = async (sessionID: string) => {
      if (await c.isSummary(sessionID)) throw new PluginError(SUMMARY_REFUSAL);
    };
    const refuseSpecialistOrSummary = async (
      sessionID: string,
      message = 'A specialist run cannot manage the specialist roster.',
    ) => {
      if (await c.isSummary(sessionID)) throw new PluginError(SUMMARY_REFUSAL);
      if (await c.isSpecialistRun(sessionID)) {
        throw new PluginError(message);
      }
    };
    return {
      async brief(sessionID) {
        const key = c.key(sessionID);
        const hit = briefs.get(key);
        if (hit && now() - hit.at < BRIEF_TTL_MS) return hit.text;
        // A roll-up summarises only the day summaries in its prompt: no memories, no project notes.
        if (await c.isSummary(sessionID)) return '';
        const info = await c.info(sessionID).catch(() => null);
        const task = (info?.title ?? '').replace(/^Yuri · /, '');
        const [context, project, workers, think] = await Promise.all([
          task ? src.context(task).catch(() => '') : Promise.resolve(''),
          src.projectBrief(info?.directory, task).catch(() => undefined),
          c.workers(sessionID).catch(() => [] as Worker[]),
          c.isThink(sessionID).catch(() => false),
        ]);
        const text = [
          `You work for Yuri on behalf of ${src.userName() || 'the user'}. Report results plainly so she can say them.`,
          workersLine(workers), context, project ?? '', rosterBlock(src.specialists?.() ?? []),
          src.harnessEnabled?.() ? (src.connectorsContext?.() ?? '') : '',
          // What the user is doing right now: a think may be about it; a job in a repo is not.
          think ? (src.aroundYou?.() ?? '') : '',
          // How the user wants things done applies to jobs as much as thinks ("deploy with pnpm").
          src.lessons?.() ?? '',
        ].filter((s) => s.trim()).join('\n\n');
        if (briefs.size >= BRIEF_CACHE_MAX) briefs.delete(briefs.keys().next().value as string);
        briefs.set(key, { at: now(), text });
        return text;
      },
      async recall(q) {
        return (await src.context(q)) || 'Nothing relevant remembered.';
      },
      // Self-management is Yuri's own THINKING only: a job or routine reads untrusted content (an
      // email, a page) that must not become a standing note or playbook section; a roll-up and a
      // specialist never manage her.
      async learn(sessionID, text) {
        if (!(await c.isThink(sessionID).catch(() => false))) throw new PluginError(ONLY_THINKS);
        if (!src.learn) throw new PluginError('Learning is not available here.');
        return src.learn(text);
      },
      async selfEdit(sessionID, edit) {
        if (!(await c.isThink(sessionID).catch(() => false))) throw new PluginError(ONLY_THINKS);
        if (!src.selfEdit) throw new PluginError('Editing the playbook is not available here.');
        return src.selfEdit(edit);
      },
      async whatHappened(sessionID, range) {
        // A roll-up summarises only the day summaries it is given; a specialist's work is not about
        // what the user had open (the same reason around-you stays out of its brief).
        await refuseSpecialistOrSummary(sessionID, "A specialist run can't read the user's activity timeline.");
        if (!src.whatHappened) throw new PluginError('Awareness is not available here.');
        return src.whatHappened(range);
      },
      async remember(sessionID, { content, type }) {
        await refuseSummary(sessionID);
        const ct = content.slice(0, MAX_CONTENT);
        if (type !== 'fact' && type !== 'preference' && type !== 'task') throw new PluginError('"type" must be fact, preference or task.');
        // Provenance travels with the note, as yuri_remember's does: it is replayed to Yuri later.
        const r = await src.saveMemory(`${ct} (via ${c.via})`, `${c.via}: ${ct.slice(0, 50)}`, type);
        if (!r.ok) throw new PluginError(r.error);
        return 'Saved.';
      },
      async person(name) { return src.person(name); },
      async notesSearch(q) { return refusal(await src.searchNotes(q)); },
      async noteRead(p) { return refusal(src.readNote(p)); },
      async noteUpdate(sessionID, p, bullets) {
        await refuseSummary(sessionID);
        return refusal(src.updateNote(p, bullets));
      },
      async notify(sessionID, m) {
        await refuseSummary(sessionID);
        await reach(c.reachAs, 'yuri_notify', { message: m });
        return 'Shown to the user.';
      },
      async ask(sessionID, q, signal, options) {
        await refuseSummary(sessionID);
        return c.ask(sessionID, q, options, signal);
      },
      async delegate(sessionID, worker, task, directory, signal, specialist) {
        await refuseSummary(sessionID);
        if (specialist) {
          await refuseSpecialistOrSummary(sessionID, "A specialist can't hand work to another specialist.");
          if (!src.specialists || !src.runSpecialist) throw new PluginError('Specialist delegation is not available here.');
          const selected = matchSpecialistName(specialist, src.specialists().filter((item) => item.enabled));
          if (!selected) throw new PluginError(`I don't have a specialist called ${specialist.replace(/^the\s+/i, '').trim()}.`);
          return src.runSpecialist(sessionID, selected, task, directory, signal);
        }
        if (!worker) throw new PluginError('A worker or specialist is required.');
        const allowed = await c.workers(sessionID).catch(() => [] as Worker[]);
        if (!allowed.includes(worker)) throw new PluginError(`The user didn't ask for ${WORKER_NAMES[worker]} on this task.`);
        return c.delegate(sessionID, worker, task, directory, signal);
      },
      async grantCheck(sessionID, action, resources, commands = []) {
        if (src.judge && await src.sessionSpecialistId?.(sessionID)) {
          if (action === 'shell') {
            // Judged on the whole command the plugin captured, never on `resources` alone. Several candidates
            // (code mode): every one must be allowed. None captured: the judge is told so, and asks.
            if (!commands.length) return { allow: (await src.judge(sessionID, action, resources, undefined))?.decision === 'allow' };
            for (const raw of commands) {
              if ((await src.judge(sessionID, action, resources, raw))?.decision !== 'allow') return { allow: false };
            }
            return { allow: true };
          }
          const judged = await src.judge(sessionID, action, resources);
          // A sub-agent always stays in the user's hands. Shell follows the judgment, which sends every command
          // to the user unless the specialist's auto mode is on (`SpecialistJudge.decide`).
          if (action === 'subagent') return { allow: false };
          return { allow: judged?.decision === 'allow' };
        }
        // Every other permission of the grant's own session is lifted (as v1 auto-approved them), but
        // not these two. A subagent waits for an approval nobody will give. A shell command inherits
        // her server's env, which holds its password and the endpoint tokens, so an unattended one
        // could answer her cards itself: shell always asks on screen. (Denies cannot be lifted here
        // anyway: the plugin only raises `ask`.)
        if (action === 'subagent' || action === 'shell') return { allow: false };
        if (await c.isSummary(sessionID)) return { allow: false };
        // Only the session the run's grant was bound to; a subagent child is a separate, unbound session.
        const grant = routineGrantForPermission(src.grants, c.grantSession(sessionID));
        if (!grant) return { allow: false };
        const target = resources.filter((r) => r && r !== '*').join(', ');
        const what = `${action}${target ? `: ${target}` : ''}`;
        const key = `${grant.runId}\0${what}`;
        const t = now();
        for (const [k, at] of recentGrants) if (t - at >= GRANT_DEDUPE_MS) recentGrants.delete(k);
        if (!recentGrants.has(key)) {
          noteAutoApprovedPermission(grant, what, src.record);
          recentGrants.set(key, t);
        }
        return { allow: true };
      },
      async specialistCreate(sessionID, input, reason) {
        await refuseSpecialistOrSummary(sessionID);
        if (!src.specialistTools) throw new PluginError('Specialist management is not available.');
        const res = await src.specialistTools.create(input, reason);
        if (!res.success) throw new PluginError(res.error ?? 'Could not create specialist.');
        return typeof res.result === 'string' ? res.result : 'Done.';
      },
      async specialistUpdate(sessionID, id, name, patch, reason) {
        await refuseSpecialistOrSummary(sessionID);
        if (!src.specialistTools) throw new PluginError('Specialist management is not available.');
        const res = await src.specialistTools.update(id, name, patch, reason);
        if (!res.success) throw new PluginError(res.error ?? 'Could not update specialist.');
        return typeof res.result === 'string' ? res.result : 'Done.';
      },
      async specialistRetire(sessionID, idOrName, reason) {
        await refuseSpecialistOrSummary(sessionID);
        if (!src.specialistTools) throw new PluginError('Specialist management is not available.');
        const res = await src.specialistTools.retire(idOrName, reason);
        if (!res.success) throw new PluginError(res.error ?? 'Could not retire specialist.');
        return typeof res.result === 'string' ? res.result : 'Done.';
      },
    };
  };

  return { opencode: methods(opencodeCaller), forRun: (run) => methods(runCaller(run)) };
}

/** The /plugin/* deps of her opencode sessions. */
export function createPluginDeps(src: PluginSources & BrainRunSources, now: () => number = Date.now): PluginRouteDeps {
  return pluginHandlers(src, now).opencode;
}
