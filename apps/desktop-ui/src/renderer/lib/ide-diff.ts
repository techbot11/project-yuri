// Yuri IDE: reverting one change of a diff. `c` is Monaco's ILineChange (1-based lines; an End of 0
// means that side is empty and its Start is the line the change sits after).

export interface LineChange { originalStartLineNumber: number; originalEndLineNumber: number; modifiedStartLineNumber: number; modifiedEndLineNumber: number }

/** `modified` with change `c` put back to what `original` has there. */
export function revertHunk(modified: string, original: string, c: LineChange): string {
  const orig = original.split('\n')
  const mod = modified.split('\n')
  const restore = c.originalEndLineNumber === 0 ? [] : orig.slice(c.originalStartLineNumber - 1, c.originalEndLineNumber)
  if (c.modifiedEndLineNumber === 0) mod.splice(c.modifiedStartLineNumber, 0, ...restore)
  else mod.splice(c.modifiedStartLineNumber - 1, c.modifiedEndLineNumber - c.modifiedStartLineNumber + 1, ...restore)
  return mod.join('\n')
}
