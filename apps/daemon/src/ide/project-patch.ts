// apps/daemon/src/ide/project-patch.ts
//
// What the UI may change on a project or a group. The store would write any mapped column it is given (a
// project's `path` included), so `ide_projects_update` / `ide_groups_*` pass through here first: a renderer
// can rename, recolour, badge, group and set scripts, never move a project to another folder.

/** The built-in group gradients (the reference's set); a custom one is `custom:#rrggbb:#rrggbb`. */
export const GROUP_GRADIENT_IDS = ['sunset', 'ocean', 'forest', 'violet', 'peach', 'cyber', 'graphite', 'ember'] as const;

const HEX = /^#[0-9a-fA-F]{6}$/;
const PMS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const text = (v: unknown, max: number): string | null => { if (typeof v !== 'string') return null; const t = v.replace(/\s+/g, ' ').trim(); return t && t.length <= max ? t : null; };

export function isGradient(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  if ((GROUP_GRADIENT_IDS as readonly string[]).includes(v)) return true;
  return /^custom:#[0-9a-fA-F]{6}:#[0-9a-fA-F]{6}$/.test(v);
}

export interface ProjectPatch { name?: string; color?: string; badge?: string | null; groupId?: string | null; packageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun' | null; worktreeSetup?: string | null; worktreeCleanup?: string | null }

/** The fields of a UI patch that are allowed and well-formed; Home keeps its name and stays ungrouped. */
export function cleanProjectPatch(patch: unknown, isHome = false): ProjectPatch {
  if (!isObj(patch)) return {};
  const out: ProjectPatch = {};
  if (!isHome && has(patch, 'name')) { const n = text(patch.name, 80); if (n) out.name = n; }
  if (has(patch, 'color') && typeof patch.color === 'string' && HEX.test(patch.color)) out.color = patch.color;
  if (has(patch, 'badge')) {
    const b = typeof patch.badge === 'string' ? patch.badge.trim().slice(0, 2).toUpperCase() : '';
    out.badge = b || null;
  }
  if (!isHome && has(patch, 'groupId') && (patch.groupId === null || (typeof patch.groupId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(patch.groupId)))) out.groupId = patch.groupId as string | null;
  if (has(patch, 'packageManager') && (patch.packageManager === null || PMS.has(patch.packageManager as string))) out.packageManager = patch.packageManager as ProjectPatch['packageManager'];
  for (const k of ['worktreeSetup', 'worktreeCleanup'] as const) {
    if (!has(patch, k)) continue;
    const v = patch[k];
    if (v === null || (typeof v === 'string' && v.length <= 10_000)) out[k] = (v as string | null) || null;
  }
  return out;
}

export function cleanGroupPatch(patch: unknown): { name?: string; gradient?: string } {
  if (!isObj(patch)) return {};
  const out: { name?: string; gradient?: string } = {};
  const n = text(patch.name, 60);
  if (n) out.name = n;
  if (isGradient(patch.gradient)) out.gradient = patch.gradient;
  return out;
}
