import { PermissionTier } from '@yuri/shared-types';
import type { ToolResult, AgentsConfig, MacPermissionNeed } from '@yuri/shared-types';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isDirectory, resolveJobCwd } from './job-cwd';
import { checkDispatch, dispatchToolText, resolveContinuation, type PastJob } from './agent-policy';

import { jobManager } from '../job-manager';
import { jobGroups } from '../job-groups';
import { persistentMemory, type TaskAction } from '@yuri/memory-engine';
import { activityLog } from '../activity-log';
import { brain } from '../brain/brain-router';
import type { Depth } from '../brain/tiers';
import type { ReasoningEffort } from '../brain/brain-choice';
import { WORKERS, namedWorkers, type Worker } from '../brain/workers';
import { gatherContext } from '../brain/recall';
import { trivialThinkReason } from '../brain/think-guard';
import { ToolRegistry } from '@yuri/tool-system';
import type { ToolParameter } from '@yuri/tool-system';

import { executeAppleScript } from '../tools/applescript';
import { runShellCommand, isWhitelisted, isDenied } from '../tools/shell';
import { isDestructiveShell } from '../approvals';
import { getTaskScheduler } from '../tasks/task-scheduler';
import { probeCi, probeHttp } from '../tasks/watch-probes';
import { findExecutable } from '../system-path';
import { typeText, pressKey } from '../tools/keyboard';
import { clickAt, moveTo, getMousePosition } from '../tools/mouse';
import { captureScreen } from '../tools/screen-capture';
import { openPath, openInEditor, EDITORS } from '../tools/open-path';
import { readClipboard, writeClipboard } from '../tools/clipboard';
import * as fileTools from '../tools/filesystem';
import * as appTools from '../tools/app-manager';
import { webSearchTool } from '../tools/web-search';
import { findConnectedTools, isConnectorToolName, useConnectedTool, type VoiceHub } from '../connectors/voice-tools';
import { gitDiff, runProjectTests } from '../tools/git-tools';
import type { RoutineService } from '../routines/service';
import type { SpecialistService } from '../specialists/service';
import { makeYuriSpecialistTools } from '../specialists/yuri-tools';
import { matchSpecialistName, namedInTask } from '../specialists/roster';
import { resolveSpecialistCwd, toSpecialistRun } from '../specialists/run';
import { describeDelivery } from '../routines/schedule';
import { saveMemoryFor } from './save-memory';
import { recordDispatchedJob } from './job-record';
import { MacPermissionNotices } from '../mac-permissions/notices';
import { classifyPermissionError } from '../mac-permissions/permission-errors';

function permissionNeed(classified: NonNullable<ReturnType<typeof classifyPermissionError>>, feature: string): MacPermissionNeed {
  return {
    kind: classified.kind,
    reason: classified.kind === 'accessibility' ? 'Click, type and press keys for you.' : `Yuri isn't allowed to control ${classified.app ?? 'that app'}.`,
    feature,
  };
}

function macControlError(output: string, notices: MacPermissionNotices | null, feature: string, action: string): string {
  const classified = classifyPermissionError(output);
  if (!classified) return output;
  notices?.raise(permissionNeed(classified, feature));
  if (classified.kind === 'automation') return `Mac Automation permission is off for Yuri, so I couldn't ${action}. I've put a button on screen to fix it.`;
  return `Mac Accessibility permission is off for Yuri, so I couldn't ${action}. I've put a button on screen to fix it.`;
}

export interface ToolAgent {
  readonly name: string;
  initialize(): Promise<void>;
  shutdown(): Promise<void>;
  handleToolCall(name: string, args: Record<string, unknown>, sessionId?: string): Promise<ToolResult>;
  getToolDeclarations(): Array<Record<string, unknown>>;
  getRegistry(): ToolRegistry;
  /** Wire the daemon's "save the current speaker's name" handler. Returns a status line. */
  setRememberSpeaker(fn: (name: string) => string): void;
  setRememberPronouns(fn: (pronouns: string, person?: string) => string): void;
  /** Wire the daemon's owner-voice approval of the user's own coding agent. Returns what to say. */
  setAnswerApproval(fn: (decision: string) => string): void;
  /** Wire the daemon's propose-an-action-on-my-agent-session handler (voice). Returns the read-back to speak. */
  setAgentAction(fn: (args: Record<string, unknown>) => string | Promise<string>): void;
  /** Wire the daemon's owner-checked voice confirm of the pending agent action. Returns what to say. */
  setConfirmAgentAction(fn: (decision: string) => string | Promise<string>): void;
  /** Wire the daemon's answer to the one open agent question. Returns what to say. */
  setAnswerAgentQuestion(fn: (answer: string) => string): void;
  /** Wire the daemon's do-not-disturb handler ("hold on, I'm on a call"). */
  setAvailability(fn: (busy: boolean, minutes: number | undefined) => string): void;
  /** Wire the daemon's in-flight `think` registry so Yuri can report what she's working on. */
  setListThoughts(fn: () => Array<{ topic: string; runningForSeconds: number }>): void;
  /** Wire the daemon's "switch provider/model" handler. Returns a human-readable status line. */
  setSwitchModel(fn: (model: string | undefined) => string): void;
  /** Wire the daemon's live background-agent settings (Settings → Background agents). */
  setAgentSettings(fn: () => AgentsConfig | undefined): void;
  /** The connected-platforms section handed to the thinker ('' when none). */
  setConnectorsContextFn(fn: (() => string) | null): void;
  /** Controls harness-only Live tool parameters. Defaults to off. */
  setHarnessEnabledFn(fn: (() => boolean) | null): void;
  /** Re-derive dispatch_subagent's description from the current agent settings. */
  refreshAgentTool(): void;
  /** Wire how a past job is found by id (the work log), for continueJob. */
  setPastJobLookup(fn: (id: string) => (PastJob & { status?: string }) | undefined): void;
  /** Wire per-project context: note work in a folder, and edit a project's notes. */
  setProjectHooks(hooks: ProjectHooks): void;
  /** Wire the user's project folders, so a job that names a project (and gets no folder) runs in it. */
  setProjectDirsFn(fn: () => string[]): void;
  /** Wire the voice switch between conversation modes. Returns a status line. */
  setConversationMode(fn: (mode: string, bargeIn: string | undefined) => string): void;
  /** Wire the on-screen approval check run before every tool call. Resolves to null
   *  when the call may go ahead, or the reason it may not. */
  setApprovalGate(fn: (name: string, args: Record<string, unknown>) => Promise<string | null>): void;
  /** Wire the over-budget check run before a think or a dispatched job starts. Resolves to
   *  null when it may start, or the reason it may not. */
  setSpendGate(fn: (label: string) => Promise<string | null>): void;
  /** Wire the connector hub behind find_connected_tools / use_connected_tool. */
  setConnectorHub(hub: VoiceHub | null): void;
  setMacPermissions(n: MacPermissionNotices | null): void;
  /** Wire the routine service behind create_routine & co. (null: they refuse honestly). */
  setRoutineService(svc: RoutineService | null): void;
  /** Wire the live specialist roster used by dispatch_subagent. */
  setSpecialistService(svc: SpecialistService | null): void;
  runTaskAction(action: TaskAction): Promise<{ text: string; exitZero?: boolean }>;
}

export interface ProjectHooks {
  /** Work just happened in this folder — make its project the active one. */
  touch(dir: string): void;
  /** Add/remove a note in a project's file (the active project when no path). Returns a status line. */
  editNotes(dir: string | undefined, note: string, text: string, action: 'add' | 'remove'): string;
  /** Yuri's compact memory of the project a folder belongs to (the active project when
   *  dir is undefined), for a coding agent's prompt. Undefined when there is none. */
  briefFor?(dir: string | undefined, task: string): Promise<string | undefined>;
  /** Search the memory vault. scope: Yuri's own notes, the user's, or both. Returns a text listing. */
  searchNotes?(query: string, scope: 'yuri' | 'mine' | 'all', project?: string): Promise<string>;
  /** Read one indexed note by the path search_notes gave; `{error}` when unknown. */
  readNote?(path: string): string | { error: string };
  /** Make the project the user named the active one. "Error: ..." when unknown. */
  setActive?(query: string): string;
}

function param(type: ToolParameter['type'], description: string, required = false, items?: ToolParameter): ToolParameter {
  const p: ToolParameter = { type, description, required }
  if (items) p.items = items
  return p
}

/** dispatch_subagent: Yuri is the orchestrator — specialists cannot call each other, so splitting is hers. */
const SPECIALIST_GROUPS =
  ' When one request needs several specialists (e.g. a frontend and a backend review), you are the orchestrator: call this once per specialist, each with only its own part and the same group label, and answer the user once when the combined result arrives. Specialists cannot call each other.';

/** think / dispatch_subagent: which model tier the run uses (the router decides when omitted). */
function depthParam(): ToolParameter {
  return {
    type: 'string', required: false, enum: ['quick', 'deep', 'max'],
    description: 'quick: small but real work that needs the brain\'s tools (one lookup in files, mail or the web), never something you can answer yourself; deep: analysis, comparison, planning, research, anything multi-step; max: a large build, multi-file refactor, migration, architecture, hard debugging, or when the user asks for your best model.',
  }
}

/** think / dispatch_subagent: a per-run reasoning effort, only when the user asked for one. */
function effortParam(): ToolParameter {
  return {
    type: 'string', required: false, enum: ['low', 'medium', 'high', 'max'],
    description: 'Only when the user asks to think hard about it (high, max) or for just a quick look (low); omit otherwise.',
  }
}

const DEPTHS: readonly Depth[] = ['quick', 'deep', 'max']
const EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'max']
/** The valid depth / effort the model passed, as options to spread (none when absent or unknown). */
function tierArgs(args: Record<string, unknown>): { depth?: Depth; effort?: ReasoningEffort } {
  const depth = DEPTHS.find((d) => d === args.depth)
  const effort = EFFORTS.find((e) => e === args.effort)
  return { ...(depth ? { depth } : {}), ...(effort ? { effort } : {}) }
}

/** dispatch_subagent / think: which of the user's CLI agents the opencode session may hand work to.
 *  Tagged on the session; the plugin refuses a delegation to any other. */
function workersParam(): ToolParameter {
  return {
    type: 'array', required: false,
    description: 'Only when the user named Claude Code or agy for this task: the background agents it may hand work to ("claude" = Claude Code, "antigravity" = agy). Omit otherwise.',
    items: { type: 'string', description: 'a background agent', enum: [...WORKERS] },
  }
}

/** The named workers, known ones only, each once (Gemini may repeat or invent values). */
function parseWorkers(v: unknown): Worker[] {
  if (!Array.isArray(v)) return []
  return WORKERS.filter((w) => v.includes(w))
}

/** The `workers` param plus any worker the task text names: Gemini often leaves the param out
 *  even when the task says "use Claude Code", and the session would then refuse the delegation. */
function taskWorkers(param: unknown, task: string): Worker[] {
  const named = new Set([...parseWorkers(param), ...namedWorkers(task)])
  return WORKERS.filter((w) => named.has(w))
}

/**
 * Category per tool for the capability map in Yuri's system prompt — kept in one
 * place so the full taxonomy is visible at a glance. MCP tools are categorized
 * as `mcp:<server>` at registration time in mcp/server-manager.ts.
 */
const TOOL_CATEGORIES: Record<string, string> = {
  // Orchestration — delegate & monitor background brains
  think: 'orchestration',
  dispatch_subagent: 'orchestration',
  check_agent_status: 'orchestration',
  cancel_agent_task: 'orchestration',
  // Automation — scheduled/recurring background tasks
  schedule_task: 'automation',
  stop_task: 'automation',
  list_tasks: 'automation',
  create_routine: 'automation',
  list_routines: 'automation',
  update_routine: 'automation',
  pause_routine: 'automation',
  resume_routine: 'automation',
  delete_routine: 'automation',
  run_routine_now: 'automation',
  // Specialists — team management
  create_specialist: 'automation',
  update_specialist: 'automation',
  retire_specialist: 'automation',
  // Memory — durable recall about the user & people
  save_memory: 'memory',
  get_memories: 'memory',
  update_memory_status: 'memory',
  delete_memory: 'memory',
  remember_speaker: 'memory',
  remember_pronouns: 'memory',
  answer_approval: 'developer',
  agent_action: 'developer',
  confirm_agent_action: 'developer',
  answer_agent_question: 'developer',
  find_connected_tools: 'integrations',
  use_connected_tool: 'integrations',
  set_availability: 'orchestration',
  list_thoughts: 'orchestration',
  // macOS control
  execute_applescript: 'macos',
  run_shell_command: 'macos',
  type_text: 'macos',
  press_key: 'macos',
  click_at: 'macos',
  get_mouse_position: 'macos',
  move_mouse_to: 'macos',
  capture_screen: 'macos',
  open_path: 'macos',
  read_clipboard: 'macos',
  write_clipboard: 'macos',
  read_file: 'macos',
  write_file: 'macos',
  list_directory: 'macos',
  search_files: 'macos',
  open_app: 'macos',
  close_app: 'macos',
  get_active_apps: 'macos',
  switch_to_app: 'macos',
  // Developer — checking code work
  git_diff: 'developer',
  run_project_tests: 'developer',
  update_project_notes: 'developer',
  search_notes: 'developer',
  read_note: 'developer',
  set_active_project: 'developer',
  open_in_editor: 'developer',
  // Web
  web_search: 'web',
  // UI & system
  show_dashboard_modal: 'ui',
  present_content: 'ui',
  set_mute: 'ui',
  set_conversation_mode: 'ui',
  switch_model: 'system',
};


const UNAVAILABLE = "That isn't available right now.";

export class ToolAgentImpl implements ToolAgent {
  readonly name = 'tool-agent';
  private registry: ToolRegistry;
  private connectorHub: VoiceHub | null = null;
  private macPermissions: MacPermissionNotices | null = null;
  private rememberSpeakerFn: ((name: string) => string) | null = null;
  private rememberPronounsFn: ((pronouns: string, person?: string) => string) | null = null;
  private answerApprovalFn: ((decision: string) => string) | null = null;
  private agentActionFn: ((args: Record<string, unknown>) => string | Promise<string>) | null = null;
  private confirmAgentActionFn: ((decision: string) => string | Promise<string>) | null = null;
  private answerAgentQuestionFn: ((answer: string) => string) | null = null;
  private availabilityFn: ((busy: boolean, minutes: number | undefined) => string) | null = null;
  private listThoughtsFn: (() => Array<{ topic: string; runningForSeconds: number }>) | null = null;
  private switchModelFn: ((model: string | undefined) => string) | null = null;
  private agentSettingsFn: (() => AgentsConfig | undefined) | null = null;
  private connectorsContextFn: (() => string) | null = null;
  private harnessEnabledFn: (() => boolean) | null = null;
  private pastJobFn: ((id: string) => (PastJob & { status?: string }) | undefined) | null = null;
  private projectHooks: ProjectHooks | null = null;
  private projectDirsFn: (() => string[]) | null = null;
  private approvalGate: ((name: string, args: Record<string, unknown>) => Promise<string | null>) | null = null;
  private spendGate: ((label: string) => Promise<string | null>) | null = null;
  private conversationModeFn: ((mode: string, bargeIn: string | undefined) => string) | null = null;
  private routineService: RoutineService | null = null;
  private specialistTools: ReturnType<typeof makeYuriSpecialistTools> | null = null;
  private specialistService: SpecialistService | null = null;

  constructor() {
    this.registry = new ToolRegistry();
    this.registerAll();
    // Apply categories in one pass (see TOOL_CATEGORIES for the taxonomy).
    for (const tool of this.registry.list()) {
      const category = TOOL_CATEGORIES[tool.name];
      if (category) tool.category = category;
    }
  }

  setRememberSpeaker(fn: (name: string) => string): void {
    this.rememberSpeakerFn = fn;
  }

  setRememberPronouns(fn: (pronouns: string, person?: string) => string): void {
    this.rememberPronounsFn = fn;
  }

  setAnswerApproval(fn: (decision: string) => string): void {
    this.answerApprovalFn = fn;
  }

  setAgentAction(fn: (args: Record<string, unknown>) => string | Promise<string>): void {
    this.agentActionFn = fn;
  }

  setConfirmAgentAction(fn: (decision: string) => string | Promise<string>): void {
    this.confirmAgentActionFn = fn;
  }

  setAnswerAgentQuestion(fn: (answer: string) => string): void {
    this.answerAgentQuestionFn = fn;
  }

  setConnectorHub(hub: VoiceHub | null): void {
    this.connectorHub = hub;
  }

  setMacPermissions(n: MacPermissionNotices | null): void {
    this.macPermissions = n;
  }

  setAvailability(fn: (busy: boolean, minutes: number | undefined) => string): void {
    this.availabilityFn = fn;
  }

  setListThoughts(fn: () => Array<{ topic: string; runningForSeconds: number }>): void {
    this.listThoughtsFn = fn;
  }

  setSwitchModel(fn: (model: string | undefined) => string): void {
    this.switchModelFn = fn;
  }

  setAgentSettings(fn: () => AgentsConfig | undefined): void {
    this.agentSettingsFn = fn;
    this.refreshAgentTool();
  }

  setConnectorsContextFn(fn: (() => string) | null): void {
    this.connectorsContextFn = fn;
  }

  setHarnessEnabledFn(fn: (() => boolean) | null): void {
    this.harnessEnabledFn = fn;
  }

  /**
   * The tool's description lists only the agents the user has enabled, so the
   * model is offered exactly what it may use. It is read when the Live session
   * starts (getToolDeclarations), so a change mid-session is ALSO told to her
   * directly by the daemon — this keeps the next session right.
   */
  setPastJobLookup(fn: (id: string) => (PastJob & { status?: string }) | undefined): void {
    this.pastJobFn = fn;
  }

  setProjectHooks(hooks: ProjectHooks): void {
    this.projectHooks = hooks;
  }

  setProjectDirsFn(fn: () => string[]): void {
    this.projectDirsFn = fn;
  }

  setApprovalGate(fn: (name: string, args: Record<string, unknown>) => Promise<string | null>): void {
    this.approvalGate = fn;
  }

  setSpendGate(fn: (label: string) => Promise<string | null>): void {
    this.spendGate = fn;
  }

  setConversationMode(fn: (mode: string, bargeIn: string | undefined) => string): void {
    this.conversationModeFn = fn;
  }

  setRoutineService(svc: RoutineService | null): void {
    this.routineService = svc;
  }

  setSpecialistTools(tools: ReturnType<typeof makeYuriSpecialistTools> | null): void {
    this.specialistTools = tools;
  }

  setSpecialistService(service: SpecialistService | null): void {
    this.specialistService = service;
  }

  /** Never let project bookkeeping fail the tool that triggered it. */
  /** Continues a past specialist job in its own session, pinned to that specialist as it is now. */
  private async continueSpecialistJob(past: PastJob & { specialistId: string }, task: string): Promise<ToolResult> {
    const fail = (error: string): ToolResult => ({ id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error });
    const owner = this.specialistService?.get(past.specialistId);
    if (!owner || !owner.enabled) {
      return fail(`That job was run by a specialist that has since been ${owner ? 'turned off' : 'removed'}, so I won't continue it without its limits. Start a new job instead.`);
    }
    const ranOn = past.brain ?? 'opencode';
    if (owner.agent !== ranOn || !past.sessionId) {
      return fail(`The ${owner.name} now runs on another agent, so that job's session can't be picked up. Start a new job for it instead.`);
    }
    const refusal = await this.specialistService!.refusal(owner);
    if (refusal) return fail(refusal);
    const run = toSpecialistRun(owner);
    const resolved = resolveSpecialistCwd(run, past.directory, path.join(os.homedir(), '.yuri', 'workspace'));
    if (!resolved.ok) return fail(resolved.error);
    const overBudget = await this.spendGate?.(task);
    if (overBudget) return fail(overBudget);
    try {
      const job = jobManager.dispatch(owner.agent as any, task, resolved.cwd, {
        specialist: run, resume: { sessionId: past.sessionId, fromJob: past.id },
      });
      recordDispatchedJob(job, task, { specialist: owner.name, 'continued from': past.id });
      return {
        id: crypto.randomUUID(), name: 'dispatch_subagent', success: true,
        result: `The ${owner.name} is picking up job ${past.id} (new ID: ${job.id}). Tell the user in one short sentence that it has started again.`,
      };
    } catch (e: any) {
      return fail(e.message);
    }
  }

  private touchProject(dir: unknown): void {
    if (typeof dir !== 'string' || !dir) return;
    try { this.projectHooks?.touch(dir); } catch (e) { console.error('[YURI:tools] project touch failed:', e); }
  }

  refreshAgentTool(): void {
    const tool = this.registry.get('dispatch_subagent');
    if (!tool) return;
    const text = dispatchToolText(this.agentSettingsFn?.());
    tool.description = `${text.description} For work covered by a specialist in the SPECIALISTS roster, pass its name as specialist; the specialist's pinned agent is used. Leave it out when no specialist fits.${SPECIALIST_GROUPS}`;
    if (tool.parameters.agent) tool.parameters.agent.description = text.agentParam;
  }

  private registerAll(): void {

    this.registry.register({
      name: 'show_dashboard_modal',
      description: 'Show a popup modal or docked side-panel on the user\'s UI dashboard to present information, files (PDFs, images), data tables, charts, text, or markdown visually.',
      parameters: {
        title: param('string', 'The title of the modal or viewer window', false),
        content: param('string', 'The content to display: a local file path (e.g. /path/to/file.pdf, chart.png, data.csv), web URL, raw CSV/JSON data, markdown, code, or text'),
        type: param('string', 'Optional type of content: "auto" (default: auto-detected), "pdf", "image", "data", "markdown", "code", or "text"', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: async () => {
        // This is a BROWSER_TOOL, so it's forwarded to the UI. The handler here is a fallback.
        return { id: crypto.randomUUID(), name: 'show_dashboard_modal', success: true, result: 'Dispatched to UI' };
      },
    });

    this.registry.register({
      name: 'present_content',
      description: 'Present rich visual content (PDF documents, images, data tables/charts, markdown, code, or local files) to the user directly on the desktop app. Content can be an absolute or relative file path (e.g. /path/to/report.pdf, ~/Downloads/data.csv, screenshot.png), a web URL, raw CSV/JSON data, or formatted markdown/code.',
      parameters: {
        title: param('string', 'Descriptive title for what is being shown', false),
        content: param('string', 'The file path, URL, data table (CSV/JSON), markdown, or text to display', true),
        type: param('string', 'Optional content hint: "auto" (auto-detected), "pdf", "image", "data", "markdown", "code", or "text"', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: async () => {
        // This is a BROWSER_TOOL, so it's forwarded to the UI. The handler here is a fallback.
        return { id: crypto.randomUUID(), name: 'present_content', success: true, result: 'Dispatched to UI' };
      },
    });

    this.registry.register({
      name: 'set_mute',
      description: "Mute or unmute the user's microphone when they ask you to (\"mute me\", \"stop listening\", \"mute yourself\", \"you can listen again\"). While muted, nothing they say reaches you — so say so before muting, and tell them the on-screen Mute button is how they turn it back on.",
      parameters: {
        muted: param('boolean', 'true to mute the microphone, false to unmute it', true),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        // A BROWSER_TOOL: the mic lives in the renderer, so this is forwarded to
        // the UI and this handler is only the fallback (see server.ts).
        return {
          id: crypto.randomUUID(), name: 'set_mute', success: true,
          result: args.muted ? 'Microphone muted' : 'Microphone unmuted',
        };
      },
    });

    this.registry.register({
      name: 'set_conversation_mode',
      description: 'Change how the user talks to you. "live": a continuous conversation — no wake word, you reply as soon as they finish (best when they are alone). "name": you only respond after "Hey Yuri" (cheapest). "listening": you judge each utterance (spends a classifier call each). bargeIn: whether they can interrupt you by talking — "headphones" (only when your voice is in headphones), "always", or "never". Your CURRENT mode is in your prompt (VOICE MODE) — never claim a mode is on without it saying so. Switching mode reconnects your voice for a moment once you finish speaking, so say one short sentence first.',
      parameters: {
        mode: param('string', '"live", "name" or "listening" (omit to change only bargeIn)'),
        bargeIn: param('string', '"headphones", "always" or "never" (optional)'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        if (!this.conversationModeFn) return { id: crypto.randomUUID(), name: 'set_conversation_mode', success: false, error: 'Mode switching is not available.' };
        const result = this.conversationModeFn(String(args.mode ?? ''), args.bargeIn ? String(args.bargeIn) : undefined);
        const failed = result.startsWith('Error:');
        return { id: crypto.randomUUID(), name: 'set_conversation_mode', success: !failed, ...(failed ? { error: result } : { result }) };
      },
    });

    this.registry.register({
      name: 'think',
      description:
        'Your deep-reasoning brain, for HARD work ONLY: real analysis, research, comparison, multi-step logic, planning, or writing something substantial. It takes seconds to a minute, so do NOT use it for anything you can answer yourself in a sentence or two — greetings, small talk, acknowledgements, simple facts, and questions about yourself or this conversation must be answered DIRECTLY with no tool call. Never call it twice for the same task: if one is already running, tell the user you are still on it and wait. Tell the user you are thinking, then call think — it runs in the background, so keep talking meanwhile. When it finishes you receive the result; relay it ONCE, naturally, in your own voice, and never restate something you have already said. (For large/long-running coding builds, use dispatch_subagent instead.)',
      parameters: {
        task: param('string', 'The full request/question to reason about, in plain language. Include any specifics the brain needs.'),
        topic: param('string', 'A SHORT label for this line of thought (3-6 words, e.g. "the pricing comparison"). You will use it to tell the user which question an answer belongs to, so make it recognisable.', false),
        workers: workersParam(),
        depth: depthParam(),
        effort: effortParam(),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        try {
          const task = args.task as string;
          // Refused before any thinker call — no quota, no extra spoken turn later.
          const trivial = trivialThinkReason(String(task ?? ''), args.topic ? String(args.topic) : undefined);
          if (trivial) return { id: crypto.randomUUID(), name: 'think', success: false, error: trivial };
          // Over today's budget: asks on screen before any thinker call.
          const overBudget = await this.spendGate?.(args.topic ? String(args.topic) : String(task ?? ''));
          if (overBudget) return { id: crypto.randomUUID(), name: 'think', success: false, error: overBudget };
          const context = await gatherContext(task);
          // The active project's memory rides along; think still runs in its neutral
          // workspace (a repo cwd makes opencode index the whole project and stall).
          const brief = await this.projectHooks?.briefFor?.(undefined, task).catch(() => undefined);
          let connectors = '';
          try { connectors = this.connectorsContextFn?.() ?? ''; } catch { /* the thinker still answers without it */ }
          const full = [brief, context, connectors].filter(Boolean).join('\n\n');
          const workers = taskWorkers(args.workers, String(task ?? ''));
          // A think only reads; anything it would change is a job (dispatch_subagent).
          // After the over-budget gate above: no brain is tried (a max think included) before it.
          const res = typeof brain.consultResult === 'function'
            ? await brain.consultResult(task, full, { profile: 'readonly', ...(workers.length ? { workers } : {}), ...tierArgs(args) })
            : { status: 'ok' as const, text: await brain.consult(task, full, { profile: 'readonly', ...(workers.length ? { workers } : {}), ...tierArgs(args) }), spoken: '', runId: '', briefBytes: 0 };
          const spoken = res.spoken || res.text;
          return {
            id: crypto.randomUUID(),
            name: 'think',
            // A cancel or a decline is the user's choice, not a failure (as before the typed status).
            success: res.status === 'ok' || res.status === 'cancelled' || res.status === 'declined',
            result: spoken,
            error: res.status === 'failed' || res.status === 'unavailable' ? spoken : undefined,
            status: res.status,
            fullText: res.text,
            runId: res.runId,
            briefBytes: res.briefBytes,
          };
        } catch (e: any) {
          return { id: crypto.randomUUID(), name: 'think', success: false, error: e.message };
        }
      },
    });

    this.registry.register({
      name: 'dispatch_subagent',
      description: 'Dispatch a LARGE, long-running coding/build task to a background sub-agent (opencode, claude or antigravity) that runs asynchronously while you keep talking. Use ONLY for heavy multi-file builds or jobs that take minutes. For quick reasoning/answers, use the `think` tool instead (it returns immediately). For work covered by a specialist in the SPECIALISTS roster, pass its name as specialist; the specialist’s pinned agent is used. Leave specialist out when none fits.' + SPECIALIST_GROUPS,
      parameters: {
        agent: param('string', 'The agent to use: "opencode", "claude" or "antigravity"'),
        task: param('string', 'The detailed prompt/task for the agent to execute'),
        workingDir: param('string', 'Optional absolute path to the directory where the agent should run', false),
        continueJob: param('string', 'Optional: the id of a PAST job (from RECENT AGENT WORK) to continue in that job\'s own session, so the agent keeps everything it already knew and did. Use when the user says "continue/pick up/finish that job", and it is also the way to answer a question a finished job asked: put the user\'s answer in task as an instruction (a finished job is never "closed"). Its agent and folder are reused; workingDir is ignored.', false),
        workers: workersParam(),
        specialist: param('string', 'The specialist from the SPECIALISTS roster whose good-at line fits, or whose name the user asked for. Leave out if none fits.', false),
        group: param('string', 'Only when one request needs SEVERAL specialists at once (e.g. "review it with the frontend and backend reviewers"): the same short label (e.g. "review auth change") on each of those dispatches, one call per specialist, each with only its own part. Their results are then reported to you together, once all are back, so you answer once. Leave out for a single job.', false),
        depth: depthParam(),
        effort: effortParam(),
        check: param('string', 'Optional check after the job, ONLY one of: "test", "typecheck", "build", "lint" (the project\'s own script; the user is asked first), "file_exists: <path inside the folder>", or "diff_non_empty". Anything else is ignored.', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const specialistService = this.specialistService;
        const task = String(args.task ?? '');
        const enabledSpecialists = specialistService?.enabled() ?? [];
        const explicitSpecialist = typeof args.specialist === 'string' ? args.specialist.trim() : '';
        const group = typeof args.group === 'string' && args.group.trim() ? args.group.trim().slice(0, 80) : undefined;
        // A name in the task wins (the user named one), except in a group: there one part's task can mention the
        // other specialist ("…while the backend reviewer checks the API"), and the explicit name is the part's owner.
        const namedSpecialist = group && explicitSpecialist ? null : namedInTask(task, enabledSpecialists);
        const specialist = namedSpecialist ?? (explicitSpecialist ? matchSpecialistName(explicitSpecialist, enabledSpecialists) : null);
        if (namedSpecialist || explicitSpecialist) {
          if (!specialist) {
            const name = namedSpecialist?.name ?? explicitSpecialist.replace(/^the\s+/i, '').trim();
            return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: `I don't have a specialist called ${name}.` };
          }
          const refusal = await specialistService!.refusal(specialist);
          if (refusal) return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: refusal };
          const specialistRun = toSpecialistRun(specialist);
          const resolved = resolveSpecialistCwd(
            specialistRun,
            typeof args.workingDir === 'string' ? args.workingDir : undefined,
            path.join(os.homedir(), '.yuri', 'workspace'),
          );
          if (!resolved.ok) return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: resolved.error };
          const overBudget = await this.spendGate?.(task);
          if (overBudget) return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: overBudget };
          try {
            const cwd = resolved.cwd;
            this.touchProject(cwd);
            const brief = await this.projectHooks?.briefFor?.(cwd, task).catch(() => undefined);
            const check = typeof args.check === 'string' ? args.check : undefined;
            const job = jobManager.dispatch(specialist.agent as any, task, cwd, {
              specialist: specialistRun,
              ...(brief ? { brief } : {}),
              ...(check ? { check } : {}),
              // A cancelled job is never announced (no onComplete), so a group would wait for it forever and
              // the other members' reports would never be told. Count it as back, with a part that says so.
              ...(group ? {
                onSettled: (settled: { id: string; status: string }) => {
                  if (settled.status !== 'cancelled' || !jobGroups.isMember(settled.id)) return;
                  const text = jobGroups.finish(settled.id, `The ${specialist.name}'s part was cancelled before it finished.`);
                  if (text) import('../tasks/task-scheduler').then((m) => m.getTaskScheduler().announce(text)).catch(() => {});
                },
              } : {}),
            });
            recordDispatchedJob(job, task, { 'specialist': specialist.name, 'cwd from': 'specialist folders', ...(group ? { group } : {}) });
            const grouped = group ? jobGroups.join(group, job.id) : false;
            return {
              id: crypto.randomUUID(), name: 'dispatch_subagent', success: true,
              result: grouped
                ? `Handing that part to the ${specialist.name}. Job dispatched (ID: ${job.id}) in group "${group}"; when every job in the group is back you get all their results together. Tell the user once (not per job) who is working on what.`
                : `Handing that to the ${specialist.name}. Job dispatched (ID: ${job.id}); tell the user that it has started and will report back when it finishes.`,
            };
          } catch (e: any) {
            return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: e.message };
          }
        }
        // The guard: a disabled agent is refused here even if she asks for it —
        // the description and her prompt tell her, this makes it true.
        const cfg = this.agentSettingsFn?.();
        let agent: string;
        let model: string | undefined;
        let cwd = args.workingDir as string | undefined;
        let resume: { sessionId: string; fromJob: string } | undefined;
        let cwdReason = '';
        if (args.continueJob) {
          const past = this.pastJobFn?.(String(args.continueJob).trim());
          if (past?.status === 'running') {
            return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: `Job ${past.id} is still running — wait for it to finish (check_agent_status), then continue it.` };
          }
          // A specialist's job continues under that specialist (its level, folders, connectors, time limit and
          // Yuri's judgment), never as a plain job on the default profile.
          if (past?.specialistId) return this.continueSpecialistJob({ ...past, specialistId: past.specialistId }, task);
          const cont = resolveContinuation(args.continueJob, past, args.agent, cfg);
          if (!cont.ok) return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: cont.error };
          const allowed = checkDispatch(cont.agent, cfg);
          agent = cont.agent;
          model = allowed.ok ? allowed.model : undefined;
          cwd = cont.cwd;
          resume = { sessionId: cont.sessionId, fromJob: String(args.continueJob).trim() };
        } else {
          const check = checkDispatch(args.agent, cfg);
          if (!check.ok) {
            return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: check.error };
          }
          agent = check.agent;
          model = check.model;
          // No (valid) folder given: find it from the task, or keep the default workspace.
          const found = resolveJobCwd({
            cwd, task: String(args.task ?? ''), projectDirs: this.projectDirsFn?.() ?? [],
            home: os.homedir(), exists: isDirectory,
            listDir: (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
          });
          cwd = found.cwd ?? undefined;
          cwdReason = found.reason;
        }
        // Over today's budget: asks on screen once the job is known to be valid, before it starts.
        const overBudget = await this.spendGate?.(String(args.task ?? ''));
        if (overBudget) return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: overBudget };
        try {
          // Touch first so a brand-new folder has a project record (and so a brief) for this very job.
          this.touchProject(cwd);
          // Not for a continued job: its session already carries the brief it started with.
          // Not without a cwd either: the job then runs in ~/.yuri/workspace, not the active
          // project, and another repo's rules would mislead it (briefFor(undefined) means "active").
          const brief = resume || !cwd ? undefined : await this.projectHooks?.briefFor?.(cwd, String(args.task)).catch(() => undefined);
          const workers = taskWorkers(args.workers, String(args.task ?? ''));
          const checkCmd = args.check ? String(args.check) : undefined;
          const job = jobManager.dispatch(agent as any, task, cwd, { model, resume, brief, ...(workers.length ? { workers } : {}), ...tierArgs(args), ...(checkCmd ? { check: checkCmd } : {}) });
          recordDispatchedJob(job, String(args.task), { 'cwd from': cwdReason });
          return {
            id: crypto.randomUUID(), name: 'dispatch_subagent', success: true,
            // Prompt Yuri to tell the user, out loud, that she's started — so they know
            // work is underway without checking the logs/activity panel.
            result: `Job dispatched (ID: ${job.id}). Tell the user right now, in one short spoken sentence and your own voice, that you've started working on this in the background and will report back when it's done. Briefly name what the task is. Then keep the conversation going. Save this Job ID and use check_agent_status to monitor it.`,
          };
        } catch (e: any) {
          return { id: crypto.randomUUID(), name: 'dispatch_subagent', success: false, error: e.message };
        }
      },
    });

    this.registry.register({
      name: 'check_agent_status',
      description: 'Check a dispatched background job: its status, its last few steps (recentSteps), and the tail of its log. Use it when the user asks how a coding job is going.',
      parameters: {
        jobId: param('string', 'The ID of the job (e.g. job_a1b2c3d4)'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const id = args.jobId as string;
        const status = jobManager.getStatus(id);
        const st = status.job?.status;
        if (st) activityLog.update(id, { status: st === 'completed' ? 'ok' : st === 'failed' ? 'failed' : 'running', detail: `status: ${st}` });
        const runningFor = status.job ? Math.round(((status.job.endTime ?? Date.now()) - status.job.startTime) / 1000) : undefined;
        return {
          id: crypto.randomUUID(), name: 'check_agent_status', success: true,
          result: {
            ...status,
            // What to answer "how's it going?" with: its last few actions, in order.
            recentSteps: jobManager.recentSteps(id),
            runningForSeconds: runningFor,
            howToReport: st === 'running'
              ? 'Answer in one or two spoken sentences from recentSteps: what it is doing now and roughly how far along. Do not read the steps out verbatim.'
              : undefined,
          },
        };
      },
    });

    this.registry.register({
      name: 'cancel_agent_task',
      description: 'Orchestrator Tool: Cancel/kill a running background sub-agent job.',
      parameters: {
        jobId: param('string', 'The ID of the job to cancel'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const success = jobManager.cancel(args.jobId as string);
        return { id: crypto.randomUUID(), name: 'cancel_agent_task', success, result: success ? 'Cancelled successfully' : 'Failed to cancel (might already be finished or invalid ID)' };
      },
    });

    this.registry.register({
      name: 'save_memory',
      description: 'Save a persistent memory, fact, preference, or background job/task for future recall.',
      parameters: {
        key: param('string', 'Short summary key (e.g. "user_name", "background_job_1")'),
        content: param('string', 'Detailed content of the memory or task'),
        type: param('string', 'Type of memory: "fact", "preference", "task", or "job"'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const r = await saveMemoryFor(args.content as string, args.key as string, args.type as string);
        if (!r.ok) return { id: crypto.randomUUID(), name: 'save_memory', success: false, error: r.error };
        return { id: crypto.randomUUID(), name: 'save_memory', success: true, result: r.memory };
      },
    });

    this.registry.register({
      name: 'remember_speaker',
      description:
        "Save the name of the person you are CURRENTLY talking to, bound to their voice, so you greet them by name next time instead of asking again. Call this right after someone says their OWN name in their own voice. Never when one person introduces another (\"this is Ritu\") before that person has spoken — the voice you just heard is the introducer's. Do NOT ask for a name if you already greeted them by name.",
      parameters: {
        name: param('string', "The person's name as you should address them", true),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const name = String((args as { name?: unknown })?.name ?? '').trim();
        if (!name) {
          return { id: crypto.randomUUID(), name: 'remember_speaker', success: false, error: 'No name provided' };
        }
        const result = this.rememberSpeakerFn
          ? this.rememberSpeakerFn(name)
          : 'Speaker memory is unavailable right now.';
        return { id: crypto.randomUUID(), name: 'remember_speaker', success: true, result };
      },
    });

    this.registry.register({
      name: 'remember_pronouns',
      description:
        "Save how a person wants to be referred to (\"she/her\", \"he/him\", \"they/them\"), so you use the right pronouns and, in Hindi/Gujarati, the right verb forms. Only when they or the user SAY it — never guess from a voice or a name.",
      parameters: {
        pronouns: param('string', 'As said, e.g. "she/her"', true),
        person: param('string', "Name of someone you already know; leave out for the person speaking now"),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const a = (args ?? {}) as { pronouns?: unknown; person?: unknown };
        const pronouns = String(a.pronouns ?? '').trim();
        if (!pronouns) return { id: crypto.randomUUID(), name: 'remember_pronouns', success: false, error: 'No pronouns provided' };
        const person = typeof a.person === 'string' && a.person.trim() ? a.person : undefined;
        const result = this.rememberPronounsFn ? this.rememberPronounsFn(pronouns, person) : 'Speaker memory is unavailable right now.';
        return { id: crypto.randomUUID(), name: 'remember_pronouns', success: true, result };
      },
    });

    this.registry.register({
      name: 'answer_approval',
      description:
        "Answers the newest pending approval from the user's own coding agent (Claude Code or OpenCode in their terminal) or from one of Yuri's specialists. Call it only after the user has just said to approve or deny that request, never on your own and never for what they said before the request appeared. It works only for the owner's voice and never grants \"always\". Yuri's other approvals (her own thinking, connector writes, rights changes) still need a click on the card. Say the result aloud.",
      parameters: {
        decision: { type: 'string', description: 'approve or deny', required: true, enum: ['approve', 'deny'] },
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const decision = String((args as { decision?: unknown })?.decision ?? '').trim();
        const result = this.answerApprovalFn ? this.answerApprovalFn(decision) : 'Voice approval is unavailable right now.';
        return { id: crypto.randomUUID(), name: 'answer_approval', success: true, result };
      },
    });

    this.registry.register({
      name: 'agent_action',
      description:
        "Manage one of the user's OWN coding-agent sessions that is already open or recent (Claude Code, OpenCode, Antigravity or Hermes, started by the user in their terminal or from the notch): send it a one-line message, or resume a past one. NEVER use this to get work done for the user — when they ask you to run an agent, have an agent do something, or start a coding task, use dispatch_subagent (your own agents). You never open new sessions in their terminal; they do that from the notch. It only PROPOSES: it returns a read-back sentence, which you say aloud and then wait for the user's yes. Nothing happens until they confirm with confirm_agent_action.",
      parameters: {
        action: { type: 'string', description: 'send or resume', required: true, enum: ['send', 'resume'] },
        session: param('string', 'The session as the user said it: its name or its folder'),
        message: param('string', 'send: the one-line text to type into the session'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const result = this.agentActionFn ? await this.agentActionFn((args ?? {}) as Record<string, unknown>) : UNAVAILABLE;
        return { id: crypto.randomUUID(), name: 'agent_action', success: true, result };
      },
    });

    this.registry.register({
      name: 'confirm_agent_action',
      description:
        "Answers the agent action Yuri just read back: yes, no, or 'send anyway' (after a send was held because the user seemed to be typing). Call it only once the user has replied after the read-back — never in the same turn as agent_action. Works only for the owner's own voice, and only for the action just read back. If it is refused, say the result aloud.",
      parameters: {
        decision: { type: 'string', description: 'yes, no or send anyway', required: true, enum: ['yes', 'no', 'send anyway'] },
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const decision = String((args as { decision?: unknown })?.decision ?? '').trim();
        const result = this.confirmAgentActionFn ? await this.confirmAgentActionFn(decision) : UNAVAILABLE;
        return { id: crypto.randomUUID(), name: 'confirm_agent_action', success: true, result };
      },
    });

    this.registry.register({
      name: 'answer_agent_question',
      description:
        "Gives the user's spoken answer to the question one of their coding agents just asked through Yuri. Only for a question Yuri read aloud, once the user has replied; pass the answer in the user's own words.",
      parameters: {
        answer: param('string', "The user's answer", true),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const answer = String((args as { answer?: unknown })?.answer ?? '').trim();
        const result = this.answerAgentQuestionFn ? this.answerAgentQuestionFn(answer) : UNAVAILABLE;
        return { id: crypto.randomUUID(), name: 'answer_agent_question', success: true, result };
      },
    });

    this.registry.register({
      name: 'find_connected_tools',
      description:
        "Search the user's connected platforms (mail, calendar, Slack, GitHub, …) for a tool that does what you need. Returns tool names with their input schemas. Call this before use_connected_tool.",
      parameters: {
        query: param('string', 'What you want to do, e.g. "unread email" or "list pull requests"', true),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const query = String((args as { query?: unknown })?.query ?? '').trim();
        const out = findConnectedTools(this.connectorHub, query);
        return { id: crypto.randomUUID(), name: 'find_connected_tools', ...out };
      },
    });

    this.registry.register({
      name: 'use_connected_tool',
      description:
        "Run one tool on a connected platform, using a name from find_connected_tools. Reads run at once; anything that sends, posts, creates, edits or deletes waits for the user to approve it on screen.",
      parameters: {
        tool: param('string', 'Full tool name from find_connected_tools, e.g. github__list_issues', true),
        arguments: param('string', 'The tool arguments as a JSON object string, matching its input schema', true),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const a = args as { tool?: unknown; arguments?: unknown };
        const out = await useConnectedTool(this.connectorHub, String(a?.tool ?? '').trim(), typeof a?.arguments === 'string' ? a.arguments : JSON.stringify(a?.arguments ?? null));
        return { id: crypto.randomUUID(), name: 'use_connected_tool', ...out };
      },
    });

    this.registry.register({
      name: 'switch_model',
      description:
        'Change which Gemini model you use for memory and profiles (and for reasoning when the thinker is not pinned to its own model). Call this when the user asks you to switch your model (e.g. "use gemini-2.5-flash", "switch to the lite model"). Your realtime voice and embeddings always stay on their own Gemini models.',
      parameters: {
        model: param('string', 'Gemini model id to switch to (e.g. "gemini-2.5-flash" or "gemini-3.1-flash-lite").', true),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const model = args.model ? String(args.model).trim() : undefined;
        const result = this.switchModelFn
          ? this.switchModelFn(model)
          : 'Model switching is unavailable right now.';
        return { id: crypto.randomUUID(), name: 'switch_model', success: true, result };
      },
    });

    this.registry.register({
      name: 'list_thoughts',
      description:
        "List the lines of thought you currently have reasoning in the background, with how long each has been running. Call this when the user asks what you're working on / doing / thinking about, when you're unsure whether you already started something, or before starting another think so you don't duplicate work.",
      parameters: {},
      permissionTier: PermissionTier.Safe,
      handler: async () => {
        const thoughts = this.listThoughtsFn ? this.listThoughtsFn() : [];
        return {
          id: crypto.randomUUID(), name: 'list_thoughts', success: true,
          result: thoughts.length === 0
            ? { thinking: [], message: 'Nothing is reasoning in the background right now.' }
            : { thinking: thoughts, message: `You have ${thoughts.length} line(s) of thought running. Tell the user what they are, briefly.` },
        };
      },
    });

    this.registry.register({
      name: 'set_availability',
      description:
        "Mute or unmute yourself when the user's attention goes elsewhere. Call with busy=true the moment the user says anything like \"hold on\", \"one sec\", \"I'm on a call\", \"I'm in a meeting\", \"give me a minute\", or you realise they've started talking to someone else — you then stay silent until they say \"Hey Yuri\" again. Call with busy=false when they say they're back or free. IMPORTANT: the call or meeting may be on their phone or another computer, so you cannot see it — trust what they tell you. Acknowledge in a few words and go quiet.",
      parameters: {
        busy: param('boolean', 'true = go quiet (user is busy/on a call), false = resume normal listening', true),
        minutes: param('number', 'Optional: how long to stay quiet, in minutes (default 60)', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const busy = (args as { busy?: unknown }).busy === true;
        const rawMinutes = Number((args as { minutes?: unknown }).minutes);
        const minutes = Number.isFinite(rawMinutes) && rawMinutes > 0 ? rawMinutes : undefined;
        const result = this.availabilityFn
          ? this.availabilityFn(busy, minutes)
          : 'Availability control is unavailable right now.';
        return { id: crypto.randomUUID(), name: 'set_availability', success: true, result };
      },
    });

    this.registry.register({
      name: 'get_memories',
      description: 'Retrieve stored persistent memories, tasks, or background jobs.',
      parameters: {
        type: param('string', 'Optional type to filter by: "fact", "preference", "task", or "job"', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const mems = persistentMemory.getMemories(args.type as any);
        return { id: crypto.randomUUID(), name: 'get_memories', success: true, result: mems };
      },
    });

    this.registry.register({
      name: 'update_memory_status',
      description: 'Update the status of a saved task or job (e.g. from pending to active or completed).',
      parameters: {
        id: param('string', 'The ID of the memory entry'),
        status: param('string', 'New status: "pending", "active", "completed", or "failed"'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const success = persistentMemory.updateStatus(args.id as string, args.status as any);
        return { id: crypto.randomUUID(), name: 'update_memory_status', success, result: success ? 'Updated' : 'Not found' };
      },
    });

    this.registry.register({
      name: 'delete_memory',
      description: 'Delete a persistent memory entry by its ID.',
      parameters: {
        id: param('string', 'The ID of the memory entry to delete'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const success = persistentMemory.deleteMemory(args.id as string);
        return { id: crypto.randomUUID(), name: 'delete_memory', success, result: success ? 'Deleted' : 'Not found' };
      },
    });

    this.registry.register({
      name: 'execute_applescript',
      description: 'Execute AppleScript on macOS. Use this to control apps (tell application "AppName" to...), automate UI (keystroke, click at), get window info, or perform any macOS automation.',
      parameters: {
        script: param('string', 'Complete AppleScript source code. Example: tell application "System Events" to keystroke "hello"'),
      },
      permissionTier: PermissionTier.Sensitive,
      handler: async (args) => {
        const output = executeAppleScript(args.script as string);
        if (output.startsWith('Error:')) {
          const classified = classifyPermissionError(output);
          if (classified) this.macPermissions?.raise(permissionNeed(classified, 'execute_applescript'));
          return { id: crypto.randomUUID(), name: 'execute_applescript', success: false, error: output + (classified ? " I've put a button on screen to fix it." : '') };
        }
        return { id: crypto.randomUUID(), name: 'execute_applescript', success: true, result: output };
      },
    });

    this.registry.register({
      name: 'run_shell_command',
      description: 'Run a shell command on macOS. A broad allowlist of dev/file commands is permitted (git, npm, pnpm, node, mkdir, cp, mv, grep, sed, find, python3, etc.). Destructive patterns (rm -rf, sudo, dd, mkfs, shutdown, pipe-to-shell, redirects to system paths) are always refused. For state-changing commands (writes, installs, git push), confirm with the user in conversation first.',
      parameters: {
        command: param('string', 'Shell command to execute (must start with a whitelisted command)'),
        timeout: param('number', 'Timeout in milliseconds (default 10000)'),
      },
      permissionTier: PermissionTier.Sensitive,
      handler: async (args) => {
        const cmd = args.command as string;
        if (!isWhitelisted(cmd)) {
          return {
            id: crypto.randomUUID(),
            name: 'run_shell_command',
            success: false,
            error: `Command not in whitelist: ${cmd.split(/\s+/)[0]}`,
          };
        }
        return {
          id: crypto.randomUUID(),
          name: 'run_shell_command',
          success: true,
          result: runShellCommand(cmd, (args.timeout as number) || 10000),
        };
      },
    });

    this.registry.register({
      name: 'type_text',
      description: 'Type a string of text using simulated keyboard input',
      parameters: {
        text: param('string', 'The text to type'),
      },
      permissionTier: PermissionTier.Approval,
      handler: async (args) => {
        const output = typeText(args.text as string);
        if (output.startsWith('Error:')) return { id: crypto.randomUUID(), name: 'type_text', success: false, error: macControlError(output, this.macPermissions, 'type_text', 'type') };
        return { id: crypto.randomUUID(), name: 'type_text', success: true, result: 'Typed successfully' };
      },
    });

    this.registry.register({
      name: 'press_key',
      description: 'Press a keyboard key by macOS key code with optional modifiers',
      parameters: {
        keyCode: param('number', 'macOS key code (e.g. 124 = right arrow, 53 = Escape)'),
        modifiers: param('array', 'Modifier keys like command down, shift down, option down, control down', false, param('string', 'Modifier key name')),
      },
      permissionTier: PermissionTier.Approval,
      handler: async (args) => {
        const output = pressKey(args.keyCode as number, args.modifiers as string[] | undefined);
        if (output.startsWith('Error:')) return { id: crypto.randomUUID(), name: 'press_key', success: false, error: macControlError(output, this.macPermissions, 'press_key', 'press that key') };
        return { id: crypto.randomUUID(), name: 'press_key', success: true, result: 'Key pressed' };
      },
    });

    this.registry.register({
      name: 'click_at',
      description: 'Click the mouse at specified screen coordinates',
      parameters: {
        x: param('number', 'X screen coordinate'),
        y: param('number', 'Y screen coordinate'),
      },
      permissionTier: PermissionTier.Approval,
      handler: async (args) => {
        const output = clickAt(args.x as number, args.y as number);
        if (output.startsWith('Error:')) return { id: crypto.randomUUID(), name: 'click_at', success: false, error: macControlError(output, this.macPermissions, 'click_at', 'click') };
        return { id: crypto.randomUUID(), name: 'click_at', success: true, result: `Clicked at (${args.x}, ${args.y})` };
      },
    });

    this.registry.register({
      name: 'get_mouse_position',
      description: 'Get the current mouse cursor position on screen',
      parameters: {},
      permissionTier: PermissionTier.Safe,
      handler: async () => {
        const pos = getMousePosition();
        return { id: crypto.randomUUID(), name: 'get_mouse_position', success: true, result: pos };
      },
    });

    this.registry.register({
      name: 'move_mouse_to',
      description: 'Move the mouse cursor to specified screen coordinates',
      parameters: {
        x: param('number', 'X screen coordinate'),
        y: param('number', 'Y screen coordinate'),
      },
      permissionTier: PermissionTier.Approval,
      handler: async (args) => {
        if (this.macPermissions?.status('accessibility') === 'missing' && process.versions.electron !== undefined) {
          this.macPermissions.raise({ kind: 'accessibility', reason: 'Click, type and press keys for you.', feature: 'move_mouse_to' });
          const error = "Mac Accessibility permission is off for Yuri, so I couldn't move the mouse. I've put a button on screen to fix it.";
          return { id: crypto.randomUUID(), name: 'move_mouse_to', success: false, error };
        }
        const output = moveTo(args.x as number, args.y as number);
        if (output.startsWith('Error:')) return { id: crypto.randomUUID(), name: 'move_mouse_to', success: false, error: macControlError(output, this.macPermissions, 'move_mouse_to', 'move the mouse') };
        return { id: crypto.randomUUID(), name: 'move_mouse_to', success: true, result: `Moved to (${args.x}, ${args.y})` };
      },
    });

    this.registry.register({
      name: 'capture_screen',
      description: 'Capture the entire screen and return as base64-encoded JPEG',
      parameters: {},
      permissionTier: PermissionTier.Sensitive,
      handler: async () => {
        const image = captureScreen();
        if (image.startsWith('Error:')) {
          if (this.macPermissions?.status('screen') === 'missing') {
            this.macPermissions?.raise({ kind: 'screen', reason: 'So she can see what\'s on your screen.', feature: 'capture_screen' });
            return { id: crypto.randomUUID(), name: 'capture_screen', success: false, error: "Mac Screen Recording permission is off for Yuri, so I couldn't capture your screen. I've put a button on screen to fix it." };
          }
          return { id: crypto.randomUUID(), name: 'capture_screen', success: false, error: image };
        }
        return { id: crypto.randomUUID(), name: 'capture_screen', success: true, result: image };
      },
    });

    this.registry.register({
      name: 'git_diff',
      description: 'Show what changed in a git repository: a per-file summary, the patch, and new untracked files. Use after a coding job, or when the user asks what changed. Summarize it out loud in a sentence or two — never read the diff aloud.',
      parameters: {
        repoPath: param('string', 'Absolute path to the repository (or any folder inside it)', true),
        staged: param('boolean', 'Only what is staged for commit (default: all uncommitted changes)'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        this.touchProject(args.repoPath);
        const result = await gitDiff(String(args.repoPath), args.staged === true);
        const failed = result.startsWith('Error:');
        return { id: crypto.randomUUID(), name: 'git_diff', success: !failed, ...(failed ? { error: result } : { result }) };
      },
    });

    this.registry.register({
      name: 'run_project_tests',
      description: 'Run a project\'s test suite and get a short verdict with any failures. Detects the command (pnpm/npm/yarn test, cargo test, go test, pytest, make test) unless one is given. Can take minutes; say you are running them first.',
      parameters: {
        projectPath: param('string', 'Absolute path to the project root', true),
        testCmd: param('string', 'Optional exact test command, if the user named one (must start with an allowed command like pnpm or npm)'),
      },
      // It executes the project's own code.
      permissionTier: PermissionTier.Sensitive,
      handler: async (args) => {
        this.touchProject(args.projectPath);
        activityLog.record({ kind: 'system', title: 'tests · running', status: 'running', refId: `tests-${String(args.projectPath)}`, detail: String(args.projectPath) });
        const result = await runProjectTests(String(args.projectPath), args.testCmd ? String(args.testCmd) : undefined);
        const passed = /Tests PASSED/.test(result);
        activityLog.update(`tests-${String(args.projectPath)}`, { status: passed ? 'ok' : 'failed', detail: result.split('\n')[2] ?? result.slice(0, 120) });
        const failed = result.startsWith('Error:');
        return { id: crypto.randomUUID(), name: 'run_project_tests', success: !failed, ...(failed ? { error: result } : { result }) };
      },
    });

    this.registry.register({
      name: 'update_project_notes',
      description: 'Save something lasting about a code project to Yuri\'s project memory, which you are given whenever that project is active and which is passed to coding agents. note: "rules" (rules the user states), "tasks" (to-dos; remove when done), "notes", "overview", or a knowledge note — "architecture", "conventions", "decisions", "gotchas" — or any short topic name (e.g. "auth flow"), which becomes its own note.',
      parameters: {
        note: param('string', 'Where it goes: rules, tasks, notes, overview, architecture, conventions, decisions, gotchas, or a topic name', true),
        text: param('string', 'One short self-contained line (or, to remove, words from it)', true),
        action: param('string', '"add" (default) or "remove"'),
        projectPath: param('string', 'The project folder. Omit for the active project.'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const note = String(args.note ?? args.section ?? '').trim();
        if (!note) return { id: crypto.randomUUID(), name: 'update_project_notes', success: false, error: 'note is required' };
        if (!this.projectHooks) return { id: crypto.randomUUID(), name: 'update_project_notes', success: false, error: 'Project notes are not available.' };
        const result = this.projectHooks.editNotes(
          args.projectPath ? String(args.projectPath) : undefined,
          note, String(args.text ?? ''), args.action === 'remove' ? 'remove' : 'add',
        );
        const failed = result.startsWith('Error:');
        return { id: crypto.randomUUID(), name: 'update_project_notes', success: !failed, ...(failed ? { error: result } : { result }) };
      },
    });

    this.registry.register({
      name: 'search_notes',
      description: 'Search your memory notes — your own project notes and, when the user has connected their Obsidian vault, their personal notes too. Use when the user asks what you or they wrote about something, or before answering a question their notes likely cover.',
      parameters: {
        query: param('string', 'What to look for, in plain words', true),
        scope: param('string', '"yuri" (your notes), "mine" (the user\'s notes) or "all" (default)'),
        project: param('string', 'Optional project name to limit your notes to'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        if (!this.projectHooks?.searchNotes) return { id: crypto.randomUUID(), name: 'search_notes', success: false, error: 'Notes are not available.' };
        const scope = args.scope === 'yuri' || args.scope === 'mine' ? args.scope : 'all';
        const result = await this.projectHooks.searchNotes(String(args.query ?? ''), scope, args.project ? String(args.project) : undefined);
        return { id: crypto.randomUUID(), name: 'search_notes', success: true, result };
      },
    });

    this.registry.register({
      name: 'read_note',
      description: 'Read one memory note in full, by the path search_notes or your ACTIVE PROJECT block gave you.',
      parameters: { path: param('string', 'The note path, exactly as listed', true) },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        if (!this.projectHooks?.readNote) return { id: crypto.randomUUID(), name: 'read_note', success: false, error: 'Notes are not available.' };
        const r = this.projectHooks.readNote(String(args.path ?? ''));
        return { id: crypto.randomUUID(), name: 'read_note', ...(typeof r === 'string' ? { success: true, result: r } : { success: false, error: `Error: ${r.error}` }) };
      },
    });

    this.registry.register({
      name: 'set_active_project',
      description: 'Make a code project the one you are working on, when the user says which project they mean ("let\'s work on yuri"). Loads your memory of it.',
      parameters: { project: param('string', 'The project name as the user said it', true) },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        if (!this.projectHooks?.setActive) return { id: crypto.randomUUID(), name: 'set_active_project', success: false, error: 'Projects are not available.' };
        const result = this.projectHooks.setActive(String(args.project ?? ''));
        const failed = result.startsWith('Error:');
        return { id: crypto.randomUUID(), name: 'set_active_project', success: !failed, ...(failed ? { error: result } : { result }) };
      },
    });

    this.registry.register({
      name: 'open_path',
      description: 'Open a file or folder path in Finder, or open it in a specific application. Use this to open directories, projects, or documents in apps like Trae, VS Code, Xcode, Finder, etc.',
      parameters: {
        path: param('string', 'Absolute file system path to open (e.g. /Users/name/Projects/my-app)'),
        appName: param('string', 'Optional application name to open with (e.g. "Finder", "Visual Studio Code", "Trae", "Xcode"). If omitted, opens in the default app for that file type.', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const result = openPath(args.path as string, args.appName as string | undefined);
        if (result.startsWith('Error:')) {
          return { id: crypto.randomUUID(), name: 'open_path', success: false, error: result };
        }
        return { id: crypto.randomUUID(), name: 'open_path', success: true, result };
      },
    });

    this.registry.register({
      name: 'open_in_editor',
      description: 'Open a file in a code editor, jumping to a line — or a folder in an editor or terminal. Use when the user says "open that file", "show me line 40", or "open a terminal there".',
      parameters: {
        path: param('string', 'Absolute path to the file or folder', true),
        line: param('number', 'Line to jump to (files only)'),
        editor: param('string', `Optional: ${EDITORS.join(', ')}. Omit to use the installed editor.`),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        this.touchProject(args.path);
        const result = await openInEditor(String(args.path), typeof args.line === 'number' ? args.line : undefined, args.editor ? String(args.editor) : undefined);
        const failed = result.startsWith('Error:');
        return { id: crypto.randomUUID(), name: 'open_in_editor', success: !failed, ...(failed ? { error: result } : { result }) };
      },
    });

    this.registry.register({
      name: 'read_clipboard',
      description: 'Read the current text content of the system clipboard',
      parameters: {},
      permissionTier: PermissionTier.Sensitive,
      handler: async () => {
        const text = readClipboard();
        return { id: crypto.randomUUID(), name: 'read_clipboard', success: true, result: text };
      },
    });

    this.registry.register({
      name: 'write_clipboard',
      description: 'Write text to the system clipboard',
      parameters: {
        text: param('string', 'Text to copy to the clipboard'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        writeClipboard(args.text as string);
        return { id: crypto.randomUUID(), name: 'write_clipboard', success: true, result: 'Written to clipboard' };
      },
    });

    this.registry.register({
      name: 'read_file',
      description: 'Read the contents of a file from the filesystem',
      parameters: {
        path: param('string', 'Absolute path to the file'),
      },
      permissionTier: PermissionTier.Sensitive,
      handler: async (args) => {
        const result = fileTools.readFile(args.path as string);
        if (result.startsWith('Error:')) {
          return { id: crypto.randomUUID(), name: 'read_file', success: false, error: result };
        }
        return { id: crypto.randomUUID(), name: 'read_file', success: true, result };
      },
    });

    this.registry.register({
      name: 'write_file',
      description: 'Write content to a file on the filesystem',
      parameters: {
        path: param('string', 'Absolute path to the file'),
        content: param('string', 'Content to write to the file'),
      },
      permissionTier: PermissionTier.Sensitive,
      handler: async (args) => {
        const result = fileTools.writeFile(args.path as string, args.content as string);
        if (result.startsWith('Error:')) {
          return { id: crypto.randomUUID(), name: 'write_file', success: false, error: result };
        }
        return { id: crypto.randomUUID(), name: 'write_file', success: true, result };
      },
    });

    this.registry.register({
      name: 'list_directory',
      description: 'List the contents of a directory on the filesystem',
      parameters: {
        path: param('string', 'Absolute path to the directory'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const result = fileTools.listDirectory(args.path as string);
        return { id: crypto.randomUUID(), name: 'list_directory', success: true, result };
      },
    });

    this.registry.register({
      name: 'search_files',
      description: 'Search for files matching a pattern in a directory',
      parameters: {
        pattern: param('string', 'File pattern (e.g. "*.ts", "*.pdf")'),
        path: param('string', 'Directory to search in'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        const result = fileTools.searchFiles(args.pattern as string, args.path as string);
        return { id: crypto.randomUUID(), name: 'search_files', success: true, result };
      },
    });

    this.registry.register({
      name: 'open_app',
      description: 'Launch a macOS application by its display name. Use this to start apps like "Safari", "Finder", "Terminal", "Trae", "Visual Studio Code", "Xcode", etc.',
      parameters: {
        name: param('string', 'Application display name (e.g. "Safari", "Finder", "Terminal", "Trae")'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        appTools.openApp(args.name as string);
        return { id: crypto.randomUUID(), name: 'open_app', success: true, result: `Opening ${args.name}` };
      },
    });

    this.registry.register({
      name: 'close_app',
      description: 'Quit a macOS application by its display name',
      parameters: {
        name: param('string', 'Application name to quit'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        appTools.closeApp(args.name as string);
        return { id: crypto.randomUUID(), name: 'close_app', success: true, result: `Closing ${args.name}` };
      },
    });

    this.registry.register({
      name: 'get_active_apps',
      description: 'List all running macOS applications with visible windows',
      parameters: {},
      permissionTier: PermissionTier.Safe,
      handler: async () => {
        const result = appTools.getActiveApps();
        return { id: crypto.randomUUID(), name: 'get_active_apps', success: true, result };
      },
    });

    this.registry.register({
      name: 'switch_to_app',
      description: 'Bring a macOS application to the foreground (activate it). Use this to switch focus to an already running app like "Trae", "Safari", "Finder", etc.',
      parameters: {
        name: param('string', 'Application display name to bring to front'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        appTools.switchToApp(args.name as string);
        return { id: crypto.randomUUID(), name: 'switch_to_app', success: true, result: `Switched to ${args.name}` };
      },
    });

    this.registry.register(webSearchTool);

    this.registerRoutineTools();

    this.registry.register({
      name: 'schedule_task',
      description: 'Start a background task. kind="interval" (repeat every everySeconds, e.g. report something), "timer" (fire once after inSeconds — reminders/alarms), or "until" (poll every everySeconds until stopWhen matches, then report once). action.type is "shell" (command), "tool" (toolName+args), "announce" (text), "http" (url, expectStatus — "tell me when the site is up") or "ci" (repoPath, branch — "tell me when the build finishes"). For http/ci with kind "until", stopWhen defaults to the check succeeding. Set speak=true to say results aloud. Only for SHORT-LIVED watchers and timers within minutes to hours: "every N seconds/minutes for now", "remind/wake me in 10 minutes", "tell me when X is done". Anything at a calendar time or repeating across days ("tomorrow at 4", "every morning", "every Friday") is create_routine, not this.',
      parameters: {
        label: param('string', 'Short name for the task (e.g. "memory-watch")'),
        kind: param('string', 'interval | timer | until'),
        everySeconds: param('number', 'Seconds between runs (interval/until). Min 3.', false),
        inSeconds: param('number', 'For timer: fire once after this many seconds', false),
        action: param('object', 'What to run: {type:"shell",command} | {type:"tool",toolName,args} | {type:"announce",text} | {type:"http",url,expectStatus?} | {type:"ci",repoPath,branch?}'),
        speak: param('boolean', 'Speak each result aloud (default true)', false),
        stopWhen: param('object', 'For until: {contains?|matches?|exitZero?|changed?}', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        try {
          const action = args.action as TaskAction | undefined;
          // Refuse now rather than poll a check that can never succeed.
          if (action?.type === 'ci' && !findExecutable('gh')) {
            return { id: crypto.randomUUID(), name: 'schedule_task', success: false, error: 'Watching CI needs the GitHub CLI (gh), which is not installed. Tell the user; offer to watch a URL instead.' };
          }
          if (action?.type === 'http' && !/^https?:\/\//i.test(action.url ?? '')) {
            return { id: crypto.randomUUID(), name: 'schedule_task', success: false, error: 'An http watch needs a full http(s):// URL.' };
          }
          const t = getTaskScheduler().create({
            label: args.label as string, kind: args.kind as any,
            everySeconds: args.everySeconds as number | undefined,
            inSeconds: args.inSeconds as number | undefined,
            action: args.action as any, stopWhen: args.stopWhen as any,
            speak: args.speak === undefined ? true : Boolean(args.speak),
          });
          return {
            id: crypto.randomUUID(), name: 'schedule_task', success: true,
            result: { id: t.id, label: t.label, _instruction: `Tell the user now, in one short spoken sentence, that you've scheduled "${t.label}" and what it will do.` },
          };
        } catch (e: any) {
          return { id: crypto.randomUUID(), name: 'schedule_task', success: false, error: e.message };
        }
      },
    });

    this.registry.register({
      name: 'stop_task',
      description: 'Stop a running background task by its id or label. Use when the user says "stop that", "cancel the reminder", etc.',
      parameters: {
        idOrLabel: param('string', 'The task id or label to stop'),
      },
      permissionTier: PermissionTier.Safe,
      handler: async (args) => {
        try {
          const stopped = getTaskScheduler().stop(args.idOrLabel as string);
          return { id: crypto.randomUUID(), name: 'stop_task', success: true, result: stopped ? 'stopped' : 'no matching task' };
        } catch (e: any) {
          return { id: crypto.randomUUID(), name: 'stop_task', success: false, error: e.message };
        }
      },
    });

    this.registry.register({
      name: 'list_tasks',
      description: 'List the currently active/scheduled background tasks.',
      parameters: {},
      permissionTier: PermissionTier.Safe,
      handler: async () => {
        try {
          return { id: crypto.randomUUID(), name: 'list_tasks', success: true, result: getTaskScheduler().list() };
        } catch (e: any) {
          return { id: crypto.randomUUID(), name: 'list_tasks', success: false, error: e.message };
        }
      },
    });
  }

  /** create/list/update/pause/resume/delete/run routines — thin wrappers over RoutineService.
   *  Service errors are passed through verbatim; with no service every tool refuses (never a fake success). */
  private registerRoutineTools(): void {
    const NO_SERVICE = 'Routines are not available right now.';
    const ok = (name: string, result: unknown): ToolResult => ({ id: crypto.randomUUID(), name, success: true, result });
    const err = (name: string, error: string): ToolResult => ({ id: crypto.randomUUID(), name, success: false, error });
    const idParam = () => param('string', 'The routine id or its exact name', true);
    const withService = (name: string, fn: (svc: RoutineService, args: Record<string, unknown>) => ToolResult) =>
      async (args: Record<string, unknown>): Promise<ToolResult> => {
        const svc = this.routineService;
        if (!svc) return err(name, NO_SERVICE);
        try { return fn(svc, args ?? {}); } catch (e: any) { return err(name, String(e?.message ?? e)); }
      };
    const idOf = (args: Record<string, unknown>) => String(args.id ?? '').trim();
    // Gemini sometimes sends an object parameter as its JSON text, and may fill fields that do
    // not apply to the type with "" or [] — dropped, so `days: []` reads as "every day", not an error.
    const scheduleArg = (v: unknown): unknown => {
      let o = v;
      if (typeof o === 'string') {
        try { o = JSON.parse(o); } catch { return v; }
      }
      if (!o || typeof o !== 'object' || Array.isArray(o)) return o;
      return Object.fromEntries(Object.entries(o).filter(([, x]) =>
        x !== null && x !== undefined && x !== '' && !(Array.isArray(x) && x.length === 0)));
    };
    // Declared field by field: an object parameter with no properties lets Gemini send {}.
    const WEEKDAY_ENUM = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    const scheduleParam = (description: string, required: boolean): ToolParameter => ({
      type: 'object', description, required,
      properties: {
        type: { type: 'string', description: 'once | daily | weekly | every', enum: ['once', 'daily', 'weekly', 'every'], required: true },
        at: { type: 'string', description: 'once only: local date and time, YYYY-MM-DDTHH:MM (e.g. 2026-10-20T16:00)' },
        time: { type: 'string', description: 'daily / weekly: 24-hour local time, HH:MM (e.g. 09:00)' },
        days: {
          type: 'array', description: 'daily only, optional: the weekdays it runs on (omit for every day)',
          items: { type: 'string', description: 'a weekday', enum: WEEKDAY_ENUM },
        },
        day: { type: 'string', description: 'weekly only: the weekday', enum: WEEKDAY_ENUM },
        minutes: { type: 'number', description: 'every only: whole minutes between runs, at least 15' },
      },
    });
    const nextLine = (text: string | null) => text ? `Next run: ${text}.` : 'It has no next run (paused or finished).';

    this.registry.register({
      name: 'create_routine',
      description:
        'Schedule work for LATER or on a REPEATING calendar time: "every morning at 9, check my mail and brief me", "every Friday at 6 pm summarise my open PRs", "tomorrow at 4 pm remind me to call the bank". It runs in the background at that time (on this Mac, while Yuri is running) and its result is delivered to the user. ' +
        'schedule is one of: {"type":"once","at":"2026-10-20T16:00"} (local date and time) · {"type":"daily","time":"09:00"} (optionally "days":["mon","tue","wed","thu","fri"] for weekdays) · {"type":"weekly","day":"fri","time":"18:00"} · {"type":"every","minutes":30} (at least 15). Times are 24-hour local HH:MM. ' +
        '"Every morning at 9 after my first greeting" means {"type":"daily","time":"09:00"} with delivery "next_greeting" — it runs at 9 and the result waits for their first hello after that. ' +
        'delivery: "next_greeting" (default: told at their next hello), "now" (spoken as soon as it finishes, plus a notification), "quiet" (only on the dashboard). ' +
        'If the timing is ambiguous ("in the morning", "regularly", "later"), ask ONE short clarifying question that proposes a default ("9 every weekday morning?") BEFORE calling. ' +
        'instruction is what to do each run, written as a complete task for a background agent (it does not see this conversation). ' +
        'allowChanges: leave false (runs are read-only) unless the instruction must send, post or change something AND the user confirmed out loud that it may make those changes on its own; the user must then also approve it on screen (if they do not, nothing is saved — tell them so). Each change then runs without asking (shell commands still ask on screen) and is logged. When it is true, say so when you read it back ("…and it can make those changes without asking"). ' +
        'Only say it is scheduled after this succeeds, and read back the next run it returns. Never use save_memory for this.',
      parameters: {
        name: param('string', 'A short name for the routine (e.g. "Morning briefing")', true),
        instruction: param('string', 'What to do on each run, as a complete self-contained task', true),
        schedule: scheduleParam('When to run: {type:"once",at:"YYYY-MM-DDTHH:MM"} | {type:"daily",time:"HH:MM",days?:["mon",…]} | {type:"weekly",day:"fri",time:"HH:MM"} | {type:"every",minutes:N≥15}', true),
        delivery: param('string', '"next_greeting" (default), "now" or "quiet"'),
        allowChanges: param('boolean', 'true only if the user confirmed out loud it may send/post/change things on its own (default false)'),
      },
      permissionTier: PermissionTier.Safe,
      handler: withService('create_routine', (svc, args) => {
        const r = svc.create({
          name: args.name as string, instruction: args.instruction as string, schedule: scheduleArg(args.schedule),
          delivery: args.delivery === undefined || args.delivery === null || args.delivery === '' ? undefined : String(args.delivery),
          allowChanges: args.allowChanges === true,
        });
        if (!r.ok) return err('create_routine', r.error);
        const nextRun = r.nextRunText ?? '';
        const readBack = `Next run: ${nextRun}, delivered ${describeDelivery(r.routine.delivery)}.`;
        const allow = r.routine.allowChanges ? ' Then add that it can make those changes without asking.' : '';
        return ok('create_routine', {
          id: r.routine.id, nextRun,
          _instruction: `Read back exactly: "${readBack}"${allow} Do not say anything else is scheduled.`,
        });
      }),
    });

    this.registry.register({
      name: 'list_routines',
      description:
        'List the user\'s routines: id, name, schedule, next run and last result. With id, that routine\'s instruction and its last run\'s full result — use this for "brief me again" / "what was in my briefing" instead of running it again.',
      parameters: {
        id: param('string', 'Optional: a routine id or exact name, for its details and last result'),
      },
      permissionTier: PermissionTier.Safe,
      handler: withService('list_routines', (svc, args) => {
        const views = svc.views();
        const key = idOf(args);
        if (!key) {
          if (!views.length) return ok('list_routines', 'No routines yet.');
          return ok('list_routines', views.map((v) => {
            const next = v.enabled ? (v.nextRunText ?? 'none') : 'paused';
            const last = v.running ? 'running now'
              : v.lastRun ? `${v.lastRun.status}${v.lastRun.summary || v.lastRun.error ? ` (${clipLine(v.lastRun.summary || v.lastRun.error || '', 160)})` : ''}`
              : 'never';
            return `${v.id} · ${v.name} · ${v.scheduleText} · next: ${next} · last: ${last}`;
          }).join('\n'));
        }
        const r = svc.resolve(key);
        const v = r ? views.find((x) => x.id === r.id) : undefined;
        if (!v) return err('list_routines', `No routine called "${key}".`);
        const lines = [
          `${v.name} (${v.id}) — ${v.scheduleText}, delivered ${v.deliveryText}${v.allowChanges ? ', may make changes without asking' : ''}.`,
          v.enabled ? `Next run: ${v.nextRunText ?? 'none'}.` : 'Paused.',
          `Instruction: ${v.instruction}`,
        ];
        const run = v.lastRun;
        if (!run) lines.push('No run yet.');
        else {
          lines.push(`Last run: ${run.status}.`);
          if (run.summary) lines.push(`Summary: ${run.summary}`);
          if (run.error) lines.push(`Error: ${run.error}`);
          if (run.detailsMd) lines.push(`Details:\n${run.detailsMd}`);
        }
        if (v.running) lines.push('It is running right now.');
        const text = lines.join('\n');
        return ok('list_routines', text.length <= 1500 ? text : `${text.slice(0, 1499)}…`);
      }),
    });

    this.registry.register({
      name: 'update_routine',
      description: 'Change a routine: its name, instruction, schedule (same shapes as create_routine), delivery or allowChanges. Pass only what changes. Read back the new next run it returns.',
      parameters: {
        id: idParam(),
        name: param('string', 'New name'),
        instruction: param('string', 'New instruction'),
        schedule: scheduleParam('New schedule, same shapes as create_routine', false),
        delivery: param('string', '"next_greeting", "now" or "quiet"'),
        allowChanges: param('boolean', 'true only if the user confirmed out loud it may make changes on its own'),
      },
      permissionTier: PermissionTier.Safe,
      handler: withService('update_routine', (svc, args) => {
        // Gemini fills fields it was not asked to change with null, "" or {}: those are "not given".
        // allowChanges in particular: only a real boolean changes it, so null never turns it off.
        const given = (v: unknown) => v !== undefined && v !== null && v !== ''
          && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);
        const patch: Record<string, unknown> = {};
        if (given(args.name)) patch.name = args.name;
        if (given(args.instruction)) patch.instruction = args.instruction;
        const schedule = scheduleArg(args.schedule);
        if (given(schedule)) patch.schedule = schedule;
        if (given(args.delivery)) patch.delivery = args.delivery;
        if (typeof args.allowChanges === 'boolean') patch.allowChanges = args.allowChanges;
        const r = svc.update(idOf(args), patch);
        if (!r.ok) return err('update_routine', r.error);
        return ok('update_routine', `Updated "${r.routine.name}". ${nextLine(r.nextRunText)}`);
      }),
    });

    this.registry.register({
      name: 'pause_routine',
      description: 'Pause a routine so it stops running until resumed.',
      parameters: { id: idParam() },
      permissionTier: PermissionTier.Safe,
      handler: withService('pause_routine', (svc, args) => {
        const r = svc.setEnabled(idOf(args), false);
        return r.ok ? ok('pause_routine', `Paused "${r.routine.name}".`) : err('pause_routine', r.error);
      }),
    });

    this.registry.register({
      name: 'resume_routine',
      description: 'Resume a paused routine from now on (missed runs are not caught up). Read back the next run it returns.',
      parameters: { id: idParam() },
      permissionTier: PermissionTier.Safe,
      handler: withService('resume_routine', (svc, args) => {
        const r = svc.setEnabled(idOf(args), true);
        return r.ok ? ok('resume_routine', `Resumed "${r.routine.name}". ${nextLine(r.nextRunText)}`) : err('resume_routine', r.error);
      }),
    });

    this.registry.register({
      name: 'delete_routine',
      description: 'Delete a routine for good (a run in progress is cancelled).',
      parameters: { id: idParam() },
      permissionTier: PermissionTier.Safe,
      handler: withService('delete_routine', (svc, args) => {
        const r = svc.resolve(idOf(args));
        const out = svc.remove(idOf(args));
        return out.ok ? ok('delete_routine', `Deleted "${r?.name ?? idOf(args)}".`) : err('delete_routine', out.error);
      }),
    });

    this.registry.register({
      name: 'run_routine_now',
      description: 'Run a routine right now, outside its schedule ("run it again", "do my briefing now"). It runs in the background; its result is delivered the routine\'s usual way.',
      parameters: { id: idParam() },
      permissionTier: PermissionTier.Safe,
      handler: withService('run_routine_now', (svc, args) => {
        const out = svc.runNow(idOf(args));
        return out.ok
          ? ok('run_routine_now', 'Started. Tell the user in one short sentence that it is running and you will tell them when it is done.')
          : err('run_routine_now', out.error);
      }),
    });

    // Yuri manages the specialist roster (spec §6.2a, Task 8)
    const withSpecialistTools = (name: string, fn: (tools: NonNullable<ToolAgentImpl['specialistTools']>, args: Record<string, unknown>) => Promise<ToolResult>) =>
      async (args: Record<string, unknown>): Promise<ToolResult> => {
        const tools = this.specialistTools;
        if (!tools) return err(name, 'Specialist management is unavailable right now.');
        try {
          return await fn(tools, args ?? {});
        } catch (e: any) {
          return err(name, String(e?.message ?? e));
        }
      };

    this.registry.register({
      name: 'create_specialist',
      description:
        'Create a new specialist role for Yuri\'s team: e.g. "Code reviewer", "Researcher", "Release-notes writer". ' +
        'By default, permission is read-only (or ask first). Raising or creating with "edits" (allowed edits in its folders) asks the user on screen first. ' +
        'Tell the user in one sentence what you changed or created.',
      parameters: {
        name: param('string', 'Specialist name (e.g. "Code reviewer")', true),
        goodAt: param('string', 'One line: what it is good at, which Yuri reads to pick it', true),
        instructions: param('string', 'Instructions / role prompt for how it works', true),
        agent: param('string', 'Brain CLI: "claude", "opencode", or "agy"', false),
        model: param('string', 'Model ID to pin for this specialist', false),
        effort: param('string', 'Reasoning effort: "default", "low", "medium", "high", "max"', false),
        permission: param('string', '"readonly" (default), "ask", or "edits" (needs user confirmation)', false),
        autoMode: param('boolean', 'Auto mode: safe read-only commands run without asking and Yuri decides other commands; dangerous actions still ask. Off by default; turning it on needs user confirmation. Only set it when the user asked for it.', false),
        folders: param('array', 'Allowed absolute project folder paths', false, param('string', 'path')),
        connectors: param('array', 'Allowed connected integration IDs', false, param('string', 'id')),
        skills: param('array', 'Skills or MCP tools to use', false, param('string', 'skill')),
        reason: param('string', 'Why this specialist was created', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: withSpecialistTools('create_specialist', async (tools, args) => {
        const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'created by voice';
        return await tools.create(args, reason);
      }),
    });

    this.registry.register({
      name: 'update_specialist',
      description:
        'Update an existing specialist\'s details (goodAt, instructions, model, effort, permission, folders, connectors, skills). ' +
        'Pass only what changes; null, "" and {} are ignored. Raising permission to "edits" asks the user on screen first. ' +
        'Tell the user in one sentence what was updated.',
      parameters: {
        id: param('string', 'Specialist ID or exact name', false),
        name: param('string', 'Specialist name (or new name)', false),
        goodAt: param('string', 'Updated what it is good at line', false),
        instructions: param('string', 'Updated instructions / role prompt', false),
        agent: param('string', 'Updated brain CLI', false),
        model: param('string', 'Updated model ID', false),
        effort: param('string', 'Updated reasoning effort', false),
        permission: param('string', 'Updated permission level', false),
        autoMode: param('boolean', 'Turn auto mode on (needs user confirmation) or off. Only set it when the user asked for it.', false),
        folders: param('array', 'Updated allowed folders', false, param('string', 'path')),
        connectors: param('array', 'Updated allowed connectors', false, param('string', 'id')),
        skills: param('array', 'Updated skills', false, param('string', 'skill')),
        reason: param('string', 'Reason for updating the specialist', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: withSpecialistTools('update_specialist', async (tools, args) => {
        const id = typeof args.id === 'string' ? args.id : undefined;
        const name = typeof args.name === 'string' ? args.name : undefined;
        const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'updated by voice';
        return await tools.update(id, name, args, reason);
      }),
    });

    this.registry.register({
      name: 'retire_specialist',
      description:
        'Retire (disable) a specialist from Yuri\'s team so it is no longer picked. Tell the user in one sentence that it was retired.',
      parameters: {
        id: param('string', 'Specialist ID or exact name to retire', true),
        reason: param('string', 'Reason for retiring the specialist', false),
      },
      permissionTier: PermissionTier.Safe,
      handler: withSpecialistTools('retire_specialist', async (tools, args) => {
        const idOrName = String(args.id ?? '').trim();
        const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'retired by voice';
        return await tools.retire(idOrName, reason);
      }),
    });
  }

  async runTaskAction(action: TaskAction): Promise<{ text: string; exitZero?: boolean }> {
    if (action.type === 'announce') return { text: action.text ?? '' };
    if (action.type === 'http') return probeHttp(action.url ?? '', action.expectStatus ?? 200);
    if (action.type === 'ci') return probeCi(action.repoPath ?? '', action.branch);
    if (action.type === 'shell') {
      const cmd = action.command ?? '';
      if (isDenied(cmd) || !isWhitelisted(cmd)) return { text: `refused: ${cmd}`, exitZero: false };
      // Unattended — nobody is there to approve it on screen.
      if (isDestructiveShell(cmd)) return { text: `refused: "${cmd}" needs on-screen approval, which a scheduled task cannot ask for`, exitZero: false };
      const out = runShellCommand(cmd, 10000);
      return { text: out, exitZero: !out.startsWith('Error:') };
    }
    // tool
    const res = await this.handleToolCall(action.toolName ?? '', action.args ?? {});
    return { text: String(res.success ? (res.result ?? 'ok') : res.error), exitZero: res.success };
  }

  async handleToolCall(name: string, args: Record<string, unknown>, sessionId = 'default'): Promise<ToolResult> {
    const tool = this.registry.get(name);
    if (!tool && this.connectorHub && isConnectorToolName(name)) {
      // She called a connector tool by its hub name instead of via use_connected_tool.
      // Same path, same approvals: the hub runs it (or returns the closest real names).
      const out = await useConnectedTool(this.connectorHub, name, JSON.stringify(args ?? {}));
      return { id: crypto.randomUUID(), name, success: out.success, ...(out.success ? { result: out.result } : { error: out.error }) };
    }
    if (!tool) {
      return {
        id: crypto.randomUUID(),
        name,
        success: false,
        error: `Unknown tool: ${name}`,
      };
    }
    
    if (tool.permissionTier === PermissionTier.Sensitive || tool.permissionTier === PermissionTier.Approval) {
      console.log(`\n[YURI:Security] Executing risky tool '${name}' (Tier: ${tool.permissionTier}). Ensure Yuri asked for verbal/chat confirmation!`);
    }
    // Some calls need a yes on screen, whatever she was told out loud (approvals.ts).
    const denial = this.approvalGate ? await this.approvalGate(name, args) : null;
    if (denial) return { id: crypto.randomUUID(), name, success: false, error: denial };

    return tool.handler(args, { sessionId });
  }

  private toGeminiParam(p: ToolParameter): Record<string, unknown> {
    const result: Record<string, unknown> = {
      type: p.type,
      description: p.description,
    }
    if (p.type === 'array' && p.items) {
      result.items = this.toGeminiParam(p.items)
    }
    if (p.type === 'object' && p.properties) {
      result.properties = Object.fromEntries(
        Object.entries(p.properties).map(([k, v]) => [k, this.toGeminiParam(v)])
      )
      const required = Object.entries(p.properties).filter(([, v]) => v.required).map(([k]) => k)
      if (required.length) result.required = required
    }
    if (p.enum) {
      result.enum = p.enum
    }
    return result
  }

  getToolDeclarations(): Array<Record<string, unknown>> {
    const harnessEnabled = this.harnessEnabledFn?.() ?? false;
    return this.registry.list().map((tool) => {
      const parameters = { ...tool.parameters };
      if (tool.name === 'dispatch_subagent' && !harnessEnabled) delete parameters.check;
      return {
        name: tool.name,
        description: tool.description,
        parameters: {
          type: 'object',
          properties: Object.fromEntries(
            Object.entries(parameters).map(([key, p]) => [key, this.toGeminiParam(p)])
          ),
          required: Object.entries(parameters)
            .filter(([, p]) => p.required)
            .map(([key]) => key),
        },
      };
    });
  }

  getRegistry(): ToolRegistry {
    return this.registry;
  }

  async initialize(): Promise<void> {
    console.log(`[YURI:tool] Agent initialized with ${this.registry.list().length} tools`);
  }

  async shutdown(): Promise<void> {
  }
}

function clipLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}
