// apps/daemon/src/ide/control/terminal-tools.ts
//
// Agent control tools for plain terminals (the same terminals as the IDE's terminal panel; their PTYs
// live in the session host). A command terminal runs one shell line through /bin/sh -c and exits with
// it; an interactive one is driven with write_terminal. create_terminal and write_terminal are NOT
// auto-allowed: the session's own permission prompt decides them, as it would its Bash tool.

import type { IdeProject, IdeTerminal } from '@yuri/shared-types';
import { realInside } from '../paths';
import type { ControlTool, ToolCtx } from './dispatch';
import { fail, inScope, outputLimit, requireStr, scopedProject, scopedTerminal, str } from './scope';

export const MAX_AGENT_TERMINALS = 16;
const CTRL_C = '\x03';

/** One shell line as a single command (pipelines and && work), quoted for the login shell's `exec`. */
export const asSingleCommand = (command: string): string => `/bin/sh -c '${command.replace(/'/g, `'\\''`)}'`;

/** Terminal output without ANSI escapes or carriage-return overdraws. */
export function toPlainText(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')            // OSC (titles, links)
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')                       // CSI
    .replace(/\x1b[@-Z\\-_]/g, '')                                   // other two-byte escapes
    .split('\n').map((l) => { const parts = l.split('\r'); return parts.filter((p) => p !== '').pop() ?? ''; }).join('\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

export function buildTerminalTools(): ControlTool[] {
  const terminal = (ctx: ToolCtx, id: string) => scopedTerminal(ctx.svc.state(), ctx.scope, id);
  const view = (t: IdeTerminal, projects: IdeProject[], live: ReadonlySet<string>, ctx: ToolCtx) => ({
    terminalId: t.id, name: t.name, projectId: t.projectId, projectName: projects.find((p) => p.id === t.projectId)?.name ?? 'unknown',
    cwd: t.cwd, command: t.command, createdBy: ctx.agentTerminals.has(t.id) ? 'agent' : 'user',
    running: live.has(t.id), exitCode: live.has(t.id) ? null : ctx.svc.exitCode(t.id),
  });

  return [
    {
      name: 'list_terminals',
      description: 'List the terminals in this project tree — interactive shells and command terminals (dev servers, scripts), whether you or the user opened them — with whether each is still running and its exit code if it has finished.',
      inputSchema: { type: 'object', properties: { projectId: { type: 'string', description: 'Limit to one project or worktree. Omit for the whole tree.' } } },
      run: async (args, ctx) => {
        const filter = str(args, 'projectId');
        if (filter) scopedProject(ctx.scope, filter);
        const live = await ctx.svc.liveIds();
        return ctx.svc.state().terminals.filter((t) => inScope(ctx.scope, t.projectId) && (!filter || t.projectId === filter)).map((t) => view(t, ctx.scope.projects, live, ctx));
      },
    },
    {
      name: 'read_terminal_output',
      description: "Read the tail of a terminal's output, with whether it is still running and its exit code. Returns plain text by default; pass raw to get the terminal bytes including ANSI escapes.",
      inputSchema: {
        type: 'object',
        properties: {
          terminalId: { type: 'string', description: 'Terminal to read.' },
          maxChars: { type: 'number', description: 'How many trailing characters to return. Default 4000, max 100000.' },
          raw: { type: 'boolean', description: 'Return raw terminal output instead of plain text.' },
        },
        required: ['terminalId'],
      },
      run: async (args, ctx) => {
        const t = terminal(ctx, requireStr(args, 'terminalId'));
        const buffer = await ctx.svc.replay(t.id);
        const running = (await ctx.svc.liveIds()).has(t.id);
        if (buffer === null) return { terminalId: t.id, output: '', running: false, exitCode: ctx.svc.exitCode(t.id), note: 'This terminal is not running, so it has no output to read.' };
        const text = args.raw === true ? buffer : toPlainText(buffer);
        const limit = outputLimit(args.maxChars);
        return { terminalId: t.id, output: text.slice(-limit), truncated: text.length > limit, running, exitCode: running ? null : ctx.svc.exitCode(t.id) };
      },
    },
    {
      name: 'create_terminal',
      description: 'Open a terminal in this project tree. With a command, it runs that command (any shell line: pipelines and && are fine) and exits when the command does — use it for dev servers, builds and test runs you want the user to be able to watch. Without one, it is an interactive shell you drive with write_terminal. Returns straight away; poll read_terminal_output for output and the exit code.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: 'Project or worktree to open it in. Defaults to your own.' },
          name: { type: 'string', description: 'Name for the terminal, shown in the IDE.' },
          command: { type: 'string', description: 'Command to run. Omit for an interactive shell.' },
          cwd: { type: 'string', description: 'Directory to start in, absolute or relative to the project. Must be inside the project. Defaults to the project root.' },
        },
      },
      run: async (args, ctx) => {
        const project = scopedProject(ctx.scope, args.projectId);
        const live = await ctx.svc.liveIds();
        const mine = ctx.svc.state().terminals.filter((t) => ctx.agentTerminals.has(t.id) && inScope(ctx.scope, t.projectId) && live.has(t.id)).length;
        if (mine >= MAX_AGENT_TERMINALS) fail(`This project already has ${mine} agent-opened terminals running, which is the limit. Close some with close_terminal before opening more.`);
        const cwdArg = str(args, 'cwd');
        const cwd = cwdArg ? realInside(project.path, cwdArg) : project.path;
        if (!cwd) fail(`"cwd" must be an existing folder inside the project (${project.path}).`);
        const command = str(args, 'command');
        const name = (str(args, 'name') ?? command)?.slice(0, 80);
        const t = await ctx.svc.createTerminal({ projectId: project.id, cwd: cwd!, ...(name ? { name } : {}), ...(command ? { command: asSingleCommand(command) } : {}) });
        ctx.agentTerminals.add(t.id);
        return { ok: true, ...view(t, ctx.scope.projects, new Set([t.id]), ctx) };
      },
    },
    {
      name: 'write_terminal',
      description: 'Type into a terminal, as if at its keyboard. By default Enter is pressed after the input, so one call runs one command in an interactive shell; set submit to false to type without sending. The call returns straight away — use read_terminal_output to see the result.',
      inputSchema: {
        type: 'object',
        properties: {
          terminalId: { type: 'string', description: 'Terminal to type into.' },
          input: { type: 'string', description: 'Text to type.' },
          submit: { type: 'boolean', description: 'Press Enter after the input. Default true.' },
        },
        required: ['terminalId', 'input'],
      },
      run: async (args, ctx) => {
        const t = terminal(ctx, requireStr(args, 'terminalId'));
        const input = requireStr(args, 'input');
        if (!(await ctx.svc.liveIds()).has(t.id)) {
          if (t.command) fail(`Terminal "${t.name}" is not running — its command has finished. Open a new one with create_terminal.`);
          await ctx.svc.openTerminal(t.id);
        }
        await ctx.svc.ptyWrite(t.id, args.submit === false ? input : `${input}\r`);
        return { ok: true, terminalId: t.id };
      },
    },
    {
      name: 'interrupt_terminal',
      description: 'Press Ctrl-C in a terminal: stops the foreground command in a shell, or asks a command terminal to exit. The terminal itself stays open.',
      inputSchema: { type: 'object', properties: { terminalId: { type: 'string', description: 'Terminal to interrupt.' } }, required: ['terminalId'] },
      run: async (args, ctx) => {
        const t = terminal(ctx, requireStr(args, 'terminalId'));
        if (!(await ctx.svc.liveIds()).has(t.id)) fail(`Terminal "${t.name}" is not running.`);
        await ctx.svc.ptyWrite(t.id, CTRL_C);
        return { ok: true, terminalId: t.id };
      },
    },
    {
      name: 'close_terminal',
      description: 'Close a terminal, killing whatever is running in it, and remove it from the IDE. Use this to clean up terminals you opened once you have what you need from them.',
      inputSchema: { type: 'object', properties: { terminalId: { type: 'string', description: 'Terminal to close.' } }, required: ['terminalId'] },
      run: async (args, ctx) => {
        const t = terminal(ctx, requireStr(args, 'terminalId'));
        await ctx.svc.removeTerminal(t.id);
        ctx.agentTerminals.delete(t.id);
        return { ok: true, closed: t.id };
      },
    },
    {
      name: 'rename_terminal',
      description: 'Rename a terminal in the IDE, so a human can tell what it is for.',
      inputSchema: { type: 'object', properties: { terminalId: { type: 'string', description: 'Terminal to rename.' }, name: { type: 'string', description: 'New name.' } }, required: ['terminalId', 'name'] },
      run: (args, ctx) => {
        const t = terminal(ctx, requireStr(args, 'terminalId'));
        if (t.scriptName) fail(`Terminal "${t.name}" is a project script, so its name is fixed.`);
        ctx.svc.renameTerminal(t.id, requireStr(args, 'name').slice(0, 80));
        return { ok: true, terminalId: t.id };
      },
    },
  ];
}
