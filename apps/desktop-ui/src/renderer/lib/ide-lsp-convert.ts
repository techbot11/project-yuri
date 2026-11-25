// Yuri IDE: LSP ⇄ Monaco shapes. Pure — Monaco's enums are passed in (MonacoEnums), so this runs in
// tests without loading the editor.

import type * as Monaco from 'monaco-editor'

export interface LspPosition { line: number; character: number }
export interface LspRange { start: LspPosition; end: LspPosition }
export interface LspDiagnostic { range: LspRange; severity?: number; message: string; code?: string | number; source?: string }
export interface MonacoEnums {
  MarkerSeverity: { Hint: number; Info: number; Warning: number; Error: number }
  CompletionItemKind: typeof Monaco.languages.CompletionItemKind
  SymbolKind: typeof Monaco.languages.SymbolKind
}
type MRange = { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }

export const toLspPosition = (p: { lineNumber: number; column: number }): LspPosition => ({ line: p.lineNumber - 1, character: p.column - 1 })

export const toMonacoRange = (r: LspRange): MRange => ({
  startLineNumber: r.start.line + 1, startColumn: r.start.character + 1, endLineNumber: r.end.line + 1, endColumn: r.end.character + 1,
})

export const fileUriToPath = (uri: string): string => (uri.startsWith('file://') ? decodeURIComponent(uri.slice(7)) : uri)
export const pathToFileUri = (abs: string): string => `file://${abs.split('/').map(encodeURIComponent).join('/')}`

export function toMonacoMarker(d: LspDiagnostic, e: MonacoEnums): Monaco.editor.IMarkerData {
  const sev: Record<number, number> = { 1: e.MarkerSeverity.Error, 2: e.MarkerSeverity.Warning, 3: e.MarkerSeverity.Info, 4: e.MarkerSeverity.Hint }
  return {
    severity: (d.severity && sev[d.severity]) || e.MarkerSeverity.Error, message: d.message,
    ...(d.source ? { source: d.source } : {}), ...(d.code !== undefined ? { code: String(d.code) } : {}),
    ...toMonacoRange(d.range),
  } as Monaco.editor.IMarkerData
}

export function toMonacoHover(h: { contents?: unknown; range?: LspRange }): { contents: { value: string }[]; range?: MRange } {
  const contents: { value: string }[] = []
  const push = (v: unknown) => { if (typeof v === 'string' && v) contents.push({ value: v }) }
  const c = h?.contents as any
  if (typeof c === 'string') push(c)
  else if (Array.isArray(c)) for (const part of c) typeof part === 'string' ? push(part) : push(`\`\`\`${part?.language ?? ''}\n${part?.value ?? ''}\n\`\`\``)
  else if (c && typeof c === 'object') push(c.value)
  return { contents, ...(h?.range ? { range: toMonacoRange(h.range) } : {}) }
}

/** Location | Location[] | LocationLink[] → {uri, range}[] (a link's selection range when it has one). */
export function normalizeLocations(result: unknown): { uri: string; range: LspRange }[] {
  if (!result) return []
  return (Array.isArray(result) ? result : [result]).flatMap((it: any) => {
    if (it?.targetUri && it.targetRange) return [{ uri: it.targetUri, range: it.targetSelectionRange ?? it.targetRange }]
    if (it?.uri && it.range) return [{ uri: it.uri, range: it.range }]
    return []
  })
}

// LSP CompletionItemKind (1-based, its own order) → Monaco's names.
const COMPLETION: (keyof typeof Monaco.languages.CompletionItemKind)[] = ['Text', 'Text', 'Method', 'Function', 'Constructor', 'Field', 'Variable', 'Class', 'Interface',
  'Module', 'Property', 'Unit', 'Value', 'Enum', 'Keyword', 'Snippet', 'Color', 'File', 'Reference', 'Folder', 'EnumMember', 'Constant', 'Struct', 'Event', 'Operator', 'TypeParameter']

export function toCompletionItem(item: any, fallback: MRange, e: MonacoEnums): Monaco.languages.CompletionItem {
  const name = (typeof item.kind === 'number' && COMPLETION[item.kind]) || 'Text'
  const doc = item.documentation
  const edit = item.textEdit
  return {
    label: item.label, kind: e.CompletionItemKind[name] ?? e.CompletionItemKind.Text,
    insertText: edit?.newText ?? item.insertText ?? item.label,
    ...(item.detail ? { detail: item.detail } : {}),
    ...(typeof doc === 'string' ? { documentation: doc } : doc?.value ? { documentation: { value: doc.value } } : {}),
    ...(item.sortText ? { sortText: item.sortText } : {}), ...(item.filterText ? { filterText: item.filterText } : {}),
    range: edit?.range ? toMonacoRange(edit.range) : edit?.replace ? toMonacoRange(edit.replace) : fallback,
  } as Monaco.languages.CompletionItem
}

// LSP SymbolKind is 1-based in Monaco's order.
const SYMBOL: (keyof typeof Monaco.languages.SymbolKind)[] = ['File', 'File', 'Module', 'Namespace', 'Package', 'Class', 'Method', 'Property', 'Field', 'Constructor', 'Enum',
  'Interface', 'Function', 'Variable', 'Constant', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Key', 'Null', 'EnumMember', 'Struct', 'Event', 'Operator', 'TypeParameter']

export function toMonacoDocumentSymbols(result: unknown, e: MonacoEnums): Monaco.languages.DocumentSymbol[] {
  if (!Array.isArray(result)) return []
  return result.map((s: any) => {
    const kind = e.SymbolKind[(typeof s.kind === 'number' && SYMBOL[s.kind]) || 'Variable'] ?? e.SymbolKind.Variable
    if (s.selectionRange && s.range) {
      return { name: s.name, detail: s.detail ?? '', kind, tags: [], range: toMonacoRange(s.range), selectionRange: toMonacoRange(s.selectionRange), children: toMonacoDocumentSymbols(s.children ?? [], e) }
    }
    const range = toMonacoRange(s.location.range)
    return { name: s.name, detail: s.containerName ?? '', kind, tags: [], range, selectionRange: range, children: [] }
  }) as Monaco.languages.DocumentSymbol[]
}
