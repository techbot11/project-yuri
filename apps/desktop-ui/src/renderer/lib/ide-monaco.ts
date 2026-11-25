// Yuri IDE: Monaco, loaded once from the bundle (never a CDN), with its language workers built by Vite,
// Yuri's token theme, and TS/JS language features turned off so the language server is the one source
// of diagnostics, hovers and completions (as the reference editor does).

import * as monaco from 'monaco-editor'
import { loader } from '@monaco-editor/react'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'
import { IDE_MONACO_THEME, themeFromTokens } from './ide-monaco-theme'

let ready = false

export function setupMonaco(): typeof monaco {
  if (ready) return monaco
  ready = true
  ;(self as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
    getWorker(_id: string, label: string) {
      if (label === 'json') return new JsonWorker()
      if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker()
      if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker()
      if (label === 'typescript' || label === 'javascript') return new TsWorker()
      return new EditorWorker()
    },
  }
  loader.config({ monaco })
  const ts = monaco.typescript
  const off = { noSemanticValidation: true, noSyntaxValidation: false, noSuggestionDiagnostics: true }
  const compiler = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.NodeJs,
    jsx: ts.JsxEmit.ReactJSX, allowJs: true, allowNonTsExtensions: true, esModuleInterop: true, isolatedModules: true, resolveJsonModule: true,
  }
  const modes = {
    completionItems: false, hovers: false, documentSymbols: false, definitions: false, references: false, documentHighlights: false,
    rename: false, diagnostics: false, documentRangeFormattingEdits: false, signatureHelp: false, onTypeFormattingEdits: false,
    codeActions: false, inlayHints: false,
  }
  for (const d of [ts.typescriptDefaults, ts.javascriptDefaults]) { d.setDiagnosticsOptions(off); d.setCompilerOptions(compiler); d.setModeConfiguration(modes) }
  const css = getComputedStyle(document.documentElement)
  monaco.editor.defineTheme(IDE_MONACO_THEME, themeFromTokens((n) => css.getPropertyValue(n)))
  return monaco
}

export { IDE_MONACO_THEME }
