import path from 'node:path';
import { isSecret, resolvedPath, within, yuriException, type JudgeRequest } from './hard-lines';

/**
 * The stand-in for a sandbox. A command on an agent with no OS sandbox (opencode, agy, Claude when its sandbox
 * is unavailable) runs with everything the user can reach, `~/.yuri`'s tokens included. Before a rule or the
 * judge may allow one, it has to be PLAIN: every word readable ahead of time exactly as the shell will see it,
 * and every path inside the specialist's folders (or one of the few things under `~/.yuri` a run may read).
 *
 * This is an allow-list of syntax on purpose. The first version listed the dangerous forms instead, and a review
 * found some forty ways past it (`cat <~/.yuri/daemon-token`, `sort "-o" ~/.zshrc`, `find . -e\xec …`): there is
 * always one more spelling. Anything not plain asks the user; it is never an error.
 */

export interface PlainWord { text: string; quoted: boolean }
export interface PlainPart { words: PlainWord[]; writes: string[] }
export type Plain = { ok: true; parts: PlainPart[] } | { ok: false; reason: string };

/** What a word may hold outside quotes. `~` only leads a word (`~/x`); wildcards are checked against the folders. */
const BARE = /[A-Za-z0-9_@%+=:,./^*?[\]-]/;
const ENDS_WORD = new Set([' ', '\t', '\n', ';', '|', '&', '>']);
const NOT_A_FILE = new Set(['/dev/null', '/dev/stdout', '/dev/stderr']);
const GLOB = /[*?[]/;
/** Statements that change what the NEXT command means (its folder, its variables, what a name runs). */
const CHANGES_THE_SHELL = new Set([
  'export', 'declare', 'typeset', 'readonly', 'local', 'unset', 'alias', 'unalias', 'function', 'source', '.', 'set',
  'shopt', 'setopt', 'unsetopt', 'trap', 'exec', 'eval', 'builtin', 'command', 'pushd', 'popd', 'hash', 'enable',
  'emulate', 'autoload', 'zmodload', 'bindkey', 'ulimit', 'umask',
]);

/**
 * Splits a command line into simple commands of dequoted words, or says why it cannot. Accepted: bare words of
 * `BARE` characters; a word that is one whole quoted string (`"foo bar"`, `'*.ts'`), or `--flag=` followed by one;
 * the separators `;` `&&` `||` `|` and newline; redirects to the null device or another descriptor (dropped) and
 * to a file (kept as a write). Refused: `$`, backticks, `\`, `( )`, `{ }`, `<`, `#`, `!`, a lone `&`, quotes inside
 * a word, a variable assignment, and statements that change the shell itself. A quoted option (`sort "-o"`) is
 * fine: the rules are matched on the dequoted words, so they see the same `-o` the program will.
 */
export function parsePlain(command: string): Plain {
  const parts: PlainPart[] = [];
  let words: PlainWord[] = [];
  let writes: string[] = [];
  let i = 0;
  const fail = (reason: string): Plain => ({ ok: false, reason });
  const endPart = () => {
    if (words.length || writes.length) parts.push({ words, writes });
    words = [];
    writes = [];
  };
  const readWord = (): PlainWord | string => {
    let text = '';
    let quoted = false;
    const start = i;
    while (i < command.length) {
      const char = command[i]!;
      if (ENDS_WORD.has(char)) break;
      if (char === '"' || char === "'") {
        // A quote opens a whole word, or the value of `--flag=`: `~/.yu"r"i` and `'a'$X'b'` are not readable ahead.
        if (text && !/^--?[A-Za-z][A-Za-z0-9-]*=$/.test(text)) return 'mixes quotes into a word';
        const close = command.indexOf(char, i + 1);
        if (close < 0) return 'has an unclosed quote';
        const inner = command.slice(i + 1, close);
        // eslint-disable-next-line no-control-regex
        if (/[\x00-\x08\x0a-\x1f\x7f]/.test(inner)) return 'has a line break inside quotes';
        if (char === '"' && /[$`\\!]/.test(inner)) return 'uses a variable or escape Yuri cannot read ahead';
        quoted = text === '';
        text += inner;
        i = close + 1;
        if (i < command.length && !ENDS_WORD.has(command[i]!)) return 'mixes quotes into a word';
        break;
      }
      if (char === '~') {
        const next = command[i + 1];
        if (i !== start || !(next === undefined || next === '/' || ENDS_WORD.has(next))) return 'uses a path Yuri cannot read ahead';
      } else if (!BARE.test(char)) {
        return char === '$' || char === '`' ? 'uses a variable Yuri cannot read ahead' : `uses ${JSON.stringify(char)}, which Yuri cannot read ahead`;
      }
      text += char;
      i += 1;
    }
    return { text, quoted };
  };

  while (i < command.length) {
    const char = command[i]!;
    if (char === ' ' || char === '\t') { i += 1; continue; }
    if (char === '\n' || char === ';') { endPart(); i += 1; continue; }
    if (char === '|') {
      if (command[i + 1] === '&') return fail('uses |&');
      endPart();
      i += command[i + 1] === '|' ? 2 : 1;
      continue;
    }
    if (char === '&' && command[i + 1] === '&') { endPart(); i += 2; continue; }
    const redirect = /^(?:\d?>>?|&>>?)/.exec(command.slice(i, i + 3));
    if (redirect) {
      i += redirect[0].length;
      if (command[i] === '|') return fail('forces a file to be overwritten');
      while (command[i] === ' ' || command[i] === '\t') i += 1;
      if (command[i] === '&') {
        const dup = /^&[0-9-](?=[\s;|&]|$)/.exec(command.slice(i, i + 3));
        if (!dup) return fail('uses a redirect Yuri cannot read ahead');
        i += 2;
        continue;
      }
      const target = readWord();
      if (typeof target === 'string') return fail(target);
      if (!target.text) return fail('uses a redirect Yuri cannot read ahead');
      if (!NOT_A_FILE.has(target.text)) writes.push(target.text);
      continue;
    }
    if (char === '&') return fail('runs something in the background');
    const word = readWord();
    if (typeof word === 'string') return fail(word);
    if (!words.length) {
      if (word.quoted) return fail('quotes the command name');
      if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word.text)) return fail('sets a variable');
      if (CHANGES_THE_SHELL.has(word.text)) return fail('changes the shell itself');
    }
    words.push(word);
  }
  endPart();
  return { ok: true, parts };
}

/** A word as the rules may see it: nothing a second parse could read as a quote, separator or redirect. */
const forRules = (text: string): string => text.replace(/[^A-Za-z0-9_@%+=:,./~^*?[\]-]/g, '_') || '_';

/**
 * Checks one unsandboxed shell request. `{ ask }` is why it must go to the user. Otherwise the command is plain
 * and stays in its folders: `canonical` is its dequoted text for the rules (one command per line, `cd` left out:
 * it was followed, not run past), and `writes` says a redirect writes a file, which no allow rule covers.
 */
export function inspectUnsandboxedShell(
  request: JudgeRequest,
  specialist: { folders: string[]; home: string },
  realpath: (value: string) => string,
): { ask: string } | { canonical: string; writes: boolean } {
  if (request.kind !== 'shell') return { canonical: '', writes: false };
  const plain = parsePlain(request.command ?? request.target);
  if (!plain.ok) return { ask: plain.reason };

  const { home } = specialist;
  const resolve = (value: string, from: string) => resolvedPath(value, from, home, realpath);
  const realHome = resolve(home, request.cwd);
  // A specialist with no folders works in Yuri's workspace (`resolveSpecialistCwd`): that is its one folder.
  const folders = specialist.folders.length ? specialist.folders : [path.join(home, '.yuri', 'workspace')];
  const roots = folders.map((folder) => resolve(folder, request.cwd));
  // A search or listing from the home folder, or from above it, walks into ~/.yuri and ~/.ssh.
  const takesInHome = (target: string) => target === realHome || `${realHome}${path.sep}`.startsWith(target === path.sep ? target : `${target}${path.sep}`);

  let cwd = resolve(request.cwd, request.cwd);
  if (takesInHome(cwd)) return { ask: 'runs in your home folder or above it' };
  if (!within(cwd, roots)) return { ask: `runs outside its folders: ${cwd}` };

  /** Why a word may not be used as a path here, or null. Every word is checked: a name with no slash is a file in `cwd`. */
  const place = (value: string, quoted: boolean, write: boolean): string | null => {
    if (!value || NOT_A_FILE.has(value)) return null;
    const glob = quoted ? null : GLOB.exec(value);
    if (glob) {
      const segments = value.split('/');
      if (segments.includes('..')) return 'uses a pattern that can climb out of its folders';
      // `.*` matches `..` in bash and sh, and a pattern over dot files can stand for `.env`.
      if (segments.some((segment) => segment.startsWith('.') && GLOB.test(segment))) return 'uses a pattern over hidden files';
    }
    const fixed = (glob ? value.slice(0, glob.index) : value) || '.';
    if (isSecret(fixed, cwd, home, realpath, write)) return 'accesses secrets';
    const target = resolve(fixed, cwd);
    if (takesInHome(target)) return 'takes in your whole home folder';
    if (within(target, roots)) return null;
    if (!write && yuriException(path.relative(realHome, target), false)) return null;
    return `${write ? 'writes' : 'reads'} outside its folders: ${value}`;
  };

  const lines: string[] = [];
  let writes = false;
  for (const part of plain.parts) {
    const [head, ...rest] = part.words;
    if (head?.text === 'cd') {
      const operands = rest.filter((word) => !word.text.startsWith('-'));
      if (operands.length !== 1 || part.writes.length) return { ask: 'changes folder in a way Yuri cannot follow' };
      const reason = place(operands[0]!.text, true, false);
      if (reason) return { ask: reason };
      cwd = resolve(operands[0]!.text, cwd);
      continue;
    }
    for (const word of rest) {
      // The word itself, the value of `--flag=value` / `of=value`, and a value glued to a short flag (`-f/path`).
      const eq = word.text.indexOf('=');
      const candidates = word.text.startsWith('-')
        ? [eq >= 0 ? word.text.slice(eq + 1) : /^-[A-Za-z]/.test(word.text) ? word.text.slice(2) : '']
        : [word.text, eq >= 0 ? word.text.slice(eq + 1) : ''];
      for (const candidate of candidates) {
        const reason = place(candidate, word.quoted, false);
        if (reason) return { ask: reason };
      }
    }
    for (const target of part.writes) {
      const reason = place(target, false, true);
      if (reason) return { ask: reason };
      writes = true;
    }
    if (part.words.length) lines.push(part.words.map((word) => forRules(word.text)).join(' '));
  }
  return { canonical: lines.join('\n'), writes };
}
