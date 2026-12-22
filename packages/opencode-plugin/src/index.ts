/**
 * The `yuri` opencode v2 server plugin, loaded only by Yuri's own opencode server
 * (OPENCODE_CONFIG_CONTENT `plugins: [{package, options: {endpoint, token}}]`).
 *
 * Types only from @opencode/plugin: `Plugin.define` is an identity function, so the bundle
 * exports the plain object and carries no runtime dependency on it.
 */
import type { Context, Plugin } from '@opencode/plugin/promise/plugin';
import type { Registration } from '@opencode/plugin/promise/registration';
import { daemonClient } from './client.js';
import { onContext, onEvaluate, onExecuteBefore, onShellCreateBefore, ShellInputs } from './hooks.js';
import { addTools } from './tools.js';

async function setup(ctx: Context) {
  const opts = (ctx.options ?? {}) as Record<string, unknown>;
  const endpoint = typeof opts.endpoint === 'string' ? opts.endpoint : '';
  const token = typeof opts.token === 'string' ? opts.token : '';
  if (!endpoint || !token) {
    console.warn('[yuri plugin] missing endpoint or token in plugin options; not loading');
    return;
  }
  const client = daemonClient({ endpoint, token });
  const shell = (ctx as Partial<Pick<Context, 'shell'>>).shell;
  const shellInputs = new ShellInputs();

  // Every handler swallows its own errors: a throwing hook would fail the user's turn.
  const settled = await Promise.allSettled([
    ctx.tool.transform((editor) => addTools(editor, client)),
    ctx.session.hook('context', (e) => onContext(client, e).catch(() => {})),
    ctx.permission.hook('evaluate', (e) => onEvaluate(client, e, shellInputs).catch(() => {})),
    ctx.tool.hook('execute.before', (e) => {
      try {
        onExecuteBefore(e, shellInputs);
      } catch {
        /* never block a tool call over the stamp */
      }
    }),
    // Older 2.x builds have no shell domain: load without it rather than not at all.
    ...(typeof shell?.hook === 'function'
      ? [shell.hook('create.before', (e) => {
          try {
            onShellCreateBefore(e);
          } catch {
            /* never block a command over its environment */
          }
        })]
      : []),
  ]);
  const regs: Registration[] = settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) {
    // Half a plugin would run tools without the permission hook (or the reverse): undo what did
    // register, then fail the load so opencode reports it (and the daemon's plugin.list check sees it).
    await Promise.allSettled(regs.map((r) => r.dispose()));
    throw failed.reason;
  }

  return async () => {
    await Promise.allSettled(regs.map((r) => r.dispose()));
  };
}

const plugin: Plugin = { id: 'yuri', setup };
export default plugin;
