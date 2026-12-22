import type { BrainId, ReasoningEffort } from './config';

export type SpecialistPermission = 'readonly' | 'ask' | 'edits';
// Specialist hues are tuned for the particle renderer, separate from Yuri's orb hues.
export const SPECIALIST_COLORS = [
  { id: 'teal', hex: '#4fd1c5' }, { id: 'violet', hex: '#b38cf5' }, { id: 'sky', hex: '#5fb4ff' },
  { id: 'lime', hex: '#a5d86b' }, { id: 'rose', hex: '#f47fb0' }, { id: 'gold', hex: '#f3cf63' },
  { id: 'mint', hex: '#7be3a8' }, { id: 'lilac', hex: '#d79cf0' },
] as const;
export type SpecialistColor = (typeof SPECIALIST_COLORS)[number]['id'];
export function pickColor(used: SpecialistColor[]): SpecialistColor {
  const counts = new Map(SPECIALIST_COLORS.map(({ id }) => [id, 0]));
  for (const id of used) counts.set(id, (counts.get(id) ?? 0) + 1);
  return SPECIALIST_COLORS.reduce((best, color) => counts.get(color.id)! < counts.get(best.id)! ? color : best).id;
}
export function colorForId(id: string): SpecialistColor {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return SPECIALIST_COLORS[(hash >>> 0) % SPECIALIST_COLORS.length]!.id;
}
/** How long one run may take at most, in minutes. Runs also stop after 10 minutes with no new step, so a stuck
 *  run ends early whatever this is; 60 is the default because whole-repo work on a slow model needs it. */
export const SPECIALIST_TIME_LIMITS = [15, 30, 60] as const;
export type SpecialistTimeLimit = (typeof SPECIALIST_TIME_LIMITS)[number];
export const DEFAULT_TIME_LIMIT: SpecialistTimeLimit = 60;

export interface Specialist {
  id: string; name: string; initials: string; goodAt: string; instructions: string;
  agent: BrainId; model: string; effort: ReasoningEffort; permission: SpecialistPermission;
  folders: string[]; connectors: string[]; skills: string[]; color: SpecialistColor; timeLimitMin: SpecialistTimeLimit; enabled: boolean;
  /** Auto mode: safe read-only commands run without a card and Yuri's judgment decides other commands, on any
   *  agent. Hard lines still ask. Off by default; without it, shell on an unsandboxed agent always asks. */
  autoMode: boolean;
  source: { kind: 'claude-agent' | 'opencode-agent'; path: string; importedAt: number; sha256: string } | null;
  createdAt: number; updatedAt: number; changedBy: 'user' | 'yuri';
}
export type SpecialistInput = Pick<Specialist, 'name' | 'goodAt' | 'instructions' | 'agent' | 'model' | 'effort' | 'permission' | 'folders' | 'connectors' | 'skills'> & { initials?: string; color?: SpecialistColor; timeLimitMin?: SpecialistTimeLimit; autoMode?: boolean };
export const SPECIALIST_LIMITS = { name: 40, initials: 2, goodAt: 160, instructions: 8000 } as const;

export function initialsFor(name: string): string {
  return name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]!.toUpperCase()).join('');
}

export function validateSpecialistInput(
  i: unknown,
): { ok: true; value: SpecialistInput } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (!i || typeof i !== 'object' || Array.isArray(i)) return { ok: false, errors: { input: 'Input must be an object' } };
  const v = i as Record<string, unknown>;
  const string = (key: string, required: boolean, max: number) => {
    if (typeof v[key] !== 'string' || (required && !(v[key] as string).trim())) errors[key] = `${key} is required`;
    else if ((v[key] as string).length > max) errors[key] = `${key} must be at most ${max} characters`;
  };
  string('name', true, SPECIALIST_LIMITS.name);
  string('goodAt', true, SPECIALIST_LIMITS.goodAt);
  string('instructions', true, SPECIALIST_LIMITS.instructions);
  if (v.initials !== undefined && (typeof v.initials !== 'string' || !v.initials.trim() || v.initials.length > SPECIALIST_LIMITS.initials)) errors.initials = 'initials must be at most 2 characters';
  if (!['opencode', 'claude', 'agy'].includes(String(v.agent))) errors.agent = 'Unknown agent';
  if (typeof v.model !== 'string' || !v.model.trim()) errors.model = 'model is required';
  if (!['default', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(v.effort))) errors.effort = 'Unknown effort';
  if (!['readonly', 'ask', 'edits'].includes(String(v.permission))) errors.permission = 'Unknown permission';
  if (v.color !== undefined && !SPECIALIST_COLORS.some(({ id }) => id === v.color)) errors.color = `color must be one of ${SPECIALIST_COLORS.map(({ id }) => id).join(', ')}`;
  if (v.timeLimitMin !== undefined && !SPECIALIST_TIME_LIMITS.some((m) => m === v.timeLimitMin)) errors.timeLimitMin = `timeLimitMin must be one of ${SPECIALIST_TIME_LIMITS.join(', ')}`;
  if (v.autoMode !== undefined && typeof v.autoMode !== 'boolean') errors.autoMode = 'autoMode must be true or false';
  for (const key of ['folders', 'connectors', 'skills']) {
    if (!Array.isArray(v[key]) || !(v[key] as unknown[]).every((x) => typeof x === 'string')) errors[key] = `${key} must be an array of strings`;
  }
  if (Array.isArray(v.folders) && v.folders.some((x) => typeof x !== 'string' || !x.startsWith('/'))) errors.folders = 'folders must be absolute paths';
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name: (v.name as string).trim(),
      initials: typeof v.initials === 'string' ? v.initials.trim().toUpperCase() : initialsFor(v.name as string),
      goodAt: (v.goodAt as string).trim(),
      instructions: v.instructions as string,
      agent: v.agent as BrainId,
      model: v.model as string,
      effort: v.effort as ReasoningEffort,
      permission: v.permission as SpecialistPermission,
      folders: v.folders as string[],
      connectors: v.connectors as string[],
      skills: v.skills as string[],
      ...(v.color === undefined ? {} : { color: v.color as SpecialistColor }),
      ...(v.timeLimitMin === undefined ? {} : { timeLimitMin: v.timeLimitMin as SpecialistTimeLimit }),
      ...(v.autoMode === undefined ? {} : { autoMode: v.autoMode as boolean }),
    },
  };
}
