// apps/daemon/src/ide/host/draft.ts
//
// Tracks what the user has typed at an agent's prompt but not sent, so a prompt typed in for them
// (submitPrompt) can erase it, send, and put it back. `known: false` means we lost track (escape
// sequences, multi-line paste) and must wait for the next Enter before injecting anything.

export interface Draft { text: string; known: boolean }

export const EMPTY_DRAFT: Draft = { text: '', known: true };
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const MAX_INLINE_PASTE = 200;
const ESC_SEQ = /\x1b(?:\[[\d;?]*[ -/]*[@-~]|O[A-Za-z]|[\s\S])?/y;
/** Focus in/out and back-tab change nothing in the line. */
const INERT_SEQ = new Set(['\x1b[I', '\x1b[O', '\x1b[Z']);

export function applyInput(draft: Draft, data: string): Draft {
  let { text, known } = draft;
  let i = 0;
  while (i < data.length) {
    if (data.startsWith(PASTE_START, i)) {
      const bodyStart = i + PASTE_START.length;
      const end = data.indexOf(PASTE_END, bodyStart);
      const body = data.slice(bodyStart, end === -1 ? undefined : end);
      if (/[\r\n]/.test(body) || body.length > MAX_INLINE_PASTE) known = false;
      else text += body;
      i = end === -1 ? data.length : end + PASTE_END.length;
      continue;
    }
    const ch = data[i]!;
    if (ch === '\x1b') {
      ESC_SEQ.lastIndex = i;
      const seq = ESC_SEQ.exec(data)?.[0] ?? ch;
      i += seq.length;
      if (INERT_SEQ.has(seq)) continue;
      if (seq === '\x1b' && known && text === '') continue;
      known = false;
      continue;
    }
    i += 1;
    if (ch === '\r' || ch === '\n') {
      if (text.endsWith('\\')) { known = false; continue; }   // a line continuation: the prompt is multi-line now
      text = ''; known = true; continue;
    }
    if (ch === '\x15') { text = ''; known = true; continue; }  // Ctrl-U clears the line
    if (ch === '\x7f' || ch === '\b') { text = [...text].slice(0, -1).join(''); continue; }
    if (ch < ' ') { known = false; continue; }
    text += ch;
  }
  return { text, known };
}

/** One DEL per character of the draft. */
export const eraseSequence = (draft: Draft): string => '\x7f'.repeat([...draft.text].length);
