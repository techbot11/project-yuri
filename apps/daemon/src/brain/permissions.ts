// apps/daemon/src/brain/permissions.ts
//
// opencode stops a session and waits when a tool needs approval. These are the
// shapes Yuri shows them in (toasts, cards, voice readback), and the mapping of
// opencode v2 `permission.asked` / `permission.replied` events onto them.

/** A pending approval, as Yuri shows it. */
export interface PermissionRequest {
  id: string;
  sessionId: string;
  directory: string;
  /** opencode's permission kind: external_directory, edit, bash, webfetch, … */
  kind: string;
  /** What it wants to touch, as opencode reports it. */
  patterns: string[];
  /** What "Always" would allow from now on. */
  always: string[];
  /** false: this card has no Always (a specialist's ask that cannot be remembered). Absent: as `always` says. */
  canAlways?: boolean;
  /** The single most telling detail — a file path, a command, a URL. */
  target?: string;
  /** One plain-language line: "wants to read a file outside its folder". */
  action: string;
  askedAt: number;
}

export type PermissionReply = 'once' | 'always' | 'reject';

/**
 * One plain-language line per permission kind (the v1 kind names, which
 * toPermissionRequest translates v2 actions to), for toasts and the voice readback.
 */
export const PERMISSION_ACTIONS: Record<string, string> = {
  external_directory: 'wants to access files outside its folder',
  edit: 'wants to edit a file',
  write: 'wants to write a file',
  bash: 'wants to run a command',
  webfetch: 'wants to fetch a web page',
  websearch: 'wants to search the web',
  read: 'wants to read a file',
  task: 'wants to start a sub-agent',
  doom_loop: 'is repeating the same step — continue anyway?',
};

export function isPermissionReply(v: unknown): v is PermissionReply {
  return v === 'once' || v === 'always' || v === 'reject';
}

// v2 action names → the v1 kinds the UI and readback already know.
const KIND: Record<string, string> = { shell: 'bash', edit: 'edit', subagent: 'task' };

const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export function toPermissionRequest(evt: any, now = Date.now()): PermissionRequest | null {
  if (evt?.type !== 'permission.asked') return null;
  const d = evt.data ?? {};
  if (typeof d.id !== 'string' || typeof d.sessionID !== 'string' || typeof d.action !== 'string') return null;
  const kind = KIND[d.action] ?? d.action;
  const patterns = asStrings(d.resources);
  let target: string | undefined;
  if (kind === 'bash') target = patterns[0];
  else if (kind === 'edit') {
    const f = d.metadata?.files?.[0]?.file;
    target = nonEmpty(f) ? f : patterns[0];
  } else target = patterns[0] !== '*' && PERMISSION_ACTIONS[kind] ? patterns[0] : d.action;
  if (!nonEmpty(target)) target = undefined;
  return {
    id: d.id,
    sessionId: d.sessionID,
    directory: typeof evt.location?.directory === 'string' ? evt.location.directory : '',
    kind,
    patterns,
    always: asStrings(d.save),
    target,
    action: PERMISSION_ACTIONS[kind] ?? `wants to use ${kind}`,
    askedAt: typeof evt.created === 'number' ? evt.created : now,
  };
}

/** The id of the request a `permission.replied` event closes, and the reply. */
export function toPermissionReplied(evt: any): { id: string; reply: string } | null {
  if (evt?.type !== 'permission.replied') return null;
  const d = evt.data ?? {};
  return typeof d.requestID === 'string' ? { id: d.requestID, reply: String(d.reply ?? '') } : null;
}
