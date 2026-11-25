// Yuri IDE: the renderer is the LSP client. Monaco models for project files (uri = file://<abs path>) are
// synced to the daemon's language server for that project (didOpen / didChange / didClose), Monaco's
// definition, hover, references, outline and completion providers ask it through `ide_lsp_request`, and
// diagnostics arrive as `ide_lsp_diagnostics` and become markers. A definition in another project file
// opens that file in its own tab.

import type * as Monaco from 'monaco-editor'
import { ideRequest } from './ide-messages'
import { isLspLanguage, languageFor, lspDocumentLanguage } from './ide-lang'
import {
  fileUriToPath, normalizeLocations, pathToFileUri, toCompletionItem, toLspPosition, toMonacoDocumentSymbols, toMonacoHover,
  toMonacoMarker, toMonacoRange, type LspDiagnostic, type MonacoEnums,
} from './ide-lsp-convert'
import type { IdeFileRead } from './ide-types'
import type { OpenRequest } from './ide-panels'

export interface LspProjectRef { projectId: string; root: string }
interface Ctx extends LspProjectRef { abs: string; rel: string; uri: string; languageId: string }

const MARKER_OWNER = 'yuri-lsp'
type DiagListener = (m: { uri: string; diagnostics: LspDiagnostic[] }) => void
const diagListeners = new Set<DiagListener>()
/** ide-messages hands `ide_lsp_diagnostics` here. */
export const ideLspBus = { diagnostics(m: { uri: string; diagnostics: LspDiagnostic[] }): void { for (const l of diagListeners) l(m) } }

let installed = false

export function installLsp(monaco: typeof Monaco, d: { projectFor(abs: string): LspProjectRef | null; open(req: OpenRequest): void }): void {
  if (installed) return
  installed = true
  const enums: MonacoEnums = { MarkerSeverity: monaco.MarkerSeverity, CompletionItemKind: monaco.languages.CompletionItemKind, SymbolKind: monaco.languages.SymbolKind }
  const docs = new Map<string, { version: number; ready: Promise<unknown> }>()
  const latest = new Map<string, LspDiagnostic[]>()

  const ctxFor = (model: Monaco.editor.ITextModel): Ctx | null => {
    if (model.uri.scheme !== 'file') return null
    const languageId = model.getLanguageId()
    if (!isLspLanguage(languageId)) return null
    const abs = model.uri.path
    const p = d.projectFor(abs)
    if (!p) return null
    return { ...p, abs, rel: abs.slice(p.root.replace(/\/+$/, '').length + 1), uri: pathToFileUri(abs), languageId }
  }
  const notify = (c: Ctx, method: string, params: unknown) => ideRequest('ide_lsp_notify', { projectId: c.projectId, languageId: c.languageId, method, params })
  const request = <T>(c: Ctx, method: string, params: unknown) => ideRequest<T>('ide_lsp_request', { projectId: c.projectId, languageId: c.languageId, method, params })

  const ensureOpen = (model: Monaco.editor.ITextModel, c: Ctx): Promise<unknown> => {
    const have = docs.get(c.uri)
    if (have) return have.ready
    const ready = notify(c, 'textDocument/didOpen', { textDocument: { uri: c.uri, languageId: lspDocumentLanguage(c.abs, c.languageId), version: model.getVersionId(), text: model.getValue() } }).catch(() => {})
    docs.set(c.uri, { version: model.getVersionId(), ready })
    return ready
  }
  const sync = async (model: Monaco.editor.ITextModel, c: Ctx) => {
    await ensureOpen(model, c)
    const doc = docs.get(c.uri)!
    const version = model.getVersionId()
    if (version === doc.version) return
    doc.version = version
    await notify(c, 'textDocument/didChange', { textDocument: { uri: c.uri, version }, contentChanges: [{ text: model.getValue() }] }).catch(() => {})
  }
  const prepare = async (model: Monaco.editor.ITextModel): Promise<Ctx | null> => {
    const c = ctxFor(model)
    if (c) await sync(model, c)
    return c
  }
  const applyMarkers = (model: Monaco.editor.ITextModel, diags: LspDiagnostic[]) =>
    monaco.editor.setModelMarkers(model, MARKER_OWNER, diags.map((x) => toMonacoMarker(x, enums)))

  monaco.editor.onDidCreateModel((model) => {
    const c = ctxFor(model)
    if (!c) return
    void ensureOpen(model, c)
    const pend = latest.get(c.uri)
    if (pend) applyMarkers(model, pend)
    let t: ReturnType<typeof setTimeout> | null = null
    const sub = model.onDidChangeContent(() => { if (t) clearTimeout(t); t = setTimeout(() => void sync(model, c), 300) })
    model.onWillDispose(() => {
      sub.dispose()
      if (t) clearTimeout(t)
      if (docs.delete(c.uri)) void notify(c, 'textDocument/didClose', { textDocument: { uri: c.uri } }).catch(() => {})
    })
  })

  diagListeners.add(({ uri, diagnostics }) => {
    latest.set(uri, diagnostics)
    const model = monaco.editor.getModel(monaco.Uri.file(fileUriToPath(uri)))
    if (model) applyMarkers(model, diagnostics)
  })

  /** Targets in other project files need a model before Monaco can peek or jump; files outside a project are dropped. */
  const toLocations = async (model: Monaco.editor.ITextModel, result: unknown): Promise<Monaco.languages.Location[]> => {
    const out: Monaco.languages.Location[] = []
    for (const loc of normalizeLocations(result).slice(0, 50)) {
      const target = fileUriToPath(loc.uri)
      const uri = monaco.Uri.file(target)
      if (target !== model.uri.path && !monaco.editor.getModel(uri)) {
        const p = d.projectFor(target)
        if (!p) continue
        const r = await ideRequest<IdeFileRead>('ide_fs_read_file', { projectId: p.projectId, path: target.slice(p.root.replace(/\/+$/, '').length + 1) }).catch(() => null)
        if (!monaco.editor.getModel(uri)) {   // another request may have created it meanwhile
          if (r?.kind !== 'text') continue
          monaco.editor.createModel(r.content, languageFor(target), uri)
        }
      }
      out.push({ uri, range: toMonacoRange(loc.range) })
    }
    return out
  }

  monaco.editor.registerEditorOpener({
    openCodeEditor(_source, resource, selection) {
      const p = resource.scheme === 'file' ? d.projectFor(resource.path) : null
      if (!p) return false
      const pos = selection && 'startLineNumber' in selection ? { line: selection.startLineNumber, column: selection.startColumn } : selection && 'lineNumber' in selection ? { line: selection.lineNumber, column: selection.column } : {}
      d.open({ kind: 'file', projectId: p.projectId, path: resource.path.slice(p.root.replace(/\/+$/, '').length + 1), ...pos })
      return true
    },
  })

  for (const lang of ['typescript', 'javascript', 'go', 'java']) {
    monaco.languages.registerDefinitionProvider(lang, {
      async provideDefinition(model, position) {
        const c = await prepare(model)
        if (!c) return null
        const res = await request(c, 'textDocument/definition', { textDocument: { uri: c.uri }, position: toLspPosition(position) }).catch(() => null)
        return toLocations(model, res)
      },
    })
    monaco.languages.registerReferenceProvider(lang, {
      async provideReferences(model, position) {
        const c = await prepare(model)
        if (!c) return null
        const res = await request(c, 'textDocument/references', { textDocument: { uri: c.uri }, position: toLspPosition(position), context: { includeDeclaration: true } }).catch(() => null)
        return toLocations(model, res)
      },
    })
    monaco.languages.registerHoverProvider(lang, {
      async provideHover(model, position) {
        const c = await prepare(model)
        if (!c) return null
        const res = await request<any>(c, 'textDocument/hover', { textDocument: { uri: c.uri }, position: toLspPosition(position) }).catch(() => null)
        return res ? toMonacoHover(res) : null
      },
    })
    monaco.languages.registerDocumentSymbolProvider(lang, {
      async provideDocumentSymbols(model) {
        const c = await prepare(model)
        if (!c) return []
        return toMonacoDocumentSymbols(await request(c, 'textDocument/documentSymbol', { textDocument: { uri: c.uri } }).catch(() => []), enums)
      },
    })
    monaco.languages.registerCompletionItemProvider(lang, {
      triggerCharacters: ['.', '"', "'", '/', '@', '<'],
      async provideCompletionItems(model, position) {
        const c = await prepare(model)
        if (!c) return { suggestions: [] }
        const res = await request<any>(c, 'textDocument/completion', { textDocument: { uri: c.uri }, position: toLspPosition(position) }).catch(() => null)
        const items: any[] = Array.isArray(res) ? res : res?.items ?? []
        const word = model.getWordUntilPosition(position)
        const fallback = { startLineNumber: position.lineNumber, startColumn: word.startColumn, endLineNumber: position.lineNumber, endColumn: word.endColumn }
        return { suggestions: items.slice(0, 500).map((i) => toCompletionItem(i, fallback, enums)), incomplete: !Array.isArray(res) && !!res?.isIncomplete }
      },
    })
  }
}
