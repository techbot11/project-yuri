import { describe, expect, it } from 'vitest'
import { fileUriToPath, normalizeLocations, pathToFileUri, toCompletionItem, toLspPosition, toMonacoDocumentSymbols, toMonacoHover, toMonacoMarker, toMonacoRange, type MonacoEnums } from './ide-lsp-convert'

const enums: MonacoEnums = {
  MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 },
  CompletionItemKind: { Text: 18, Method: 0, Function: 1 } as never,
  SymbolKind: { Function: 11, Class: 4, Variable: 12 } as never,
}
const r = { start: { line: 0, character: 2 }, end: { line: 1, character: 0 } }

describe('lsp convert', () => {
  it('converts LSP ranges (0-based) to Monaco (1-based) and back', () => {
    expect(toMonacoRange(r)).toEqual({ startLineNumber: 1, startColumn: 3, endLineNumber: 2, endColumn: 1 })
    expect(toLspPosition({ lineNumber: 3, column: 5 })).toEqual({ line: 2, character: 4 })
    expect(pathToFileUri('/a b/c#.ts')).toBe('file:///a%20b/c%23.ts')
    expect(fileUriToPath('file:///a%20b/c%23.ts')).toBe('/a b/c#.ts')
  })

  it('markers keep severity', () => {
    expect(toMonacoMarker({ range: r, severity: 2, message: 'm', source: 'ts', code: 2304 }, enums)).toEqual({
      severity: 4, message: 'm', source: 'ts', code: '2304', startLineNumber: 1, startColumn: 3, endLineNumber: 2, endColumn: 1,
    })
    expect(toMonacoMarker({ range: r, message: 'x' }, enums).severity).toBe(8)
  })

  it('normalizeLocations accepts Location, Location[] and LocationLink[]', () => {
    const loc = { uri: 'file:///a.ts', range: r }
    expect(normalizeLocations(loc)).toEqual([loc])
    expect(normalizeLocations([loc, null])).toEqual([loc])
    expect(normalizeLocations([{ targetUri: 'file:///b.ts', targetRange: r, targetSelectionRange: { start: r.start, end: r.start } }]))
      .toEqual([{ uri: 'file:///b.ts', range: { start: r.start, end: r.start } }])
    expect(normalizeLocations(null)).toEqual([])
  })

  it('hover, symbols and completions', () => {
    expect(toMonacoHover({ contents: [{ language: 'ts', value: 'let x' }, 'doc'] }).contents).toEqual([{ value: '```ts\nlet x\n```' }, { value: 'doc' }])
    expect(toMonacoHover({ contents: { kind: 'markdown', value: '**b**' } }).contents).toEqual([{ value: '**b**' }])
    const syms = toMonacoDocumentSymbols([{ name: 'f', kind: 12, range: r, selectionRange: r, children: [{ name: 'g', kind: 5, range: r, selectionRange: r }] }], enums)
    expect(syms[0]).toMatchObject({ name: 'f', kind: 11, children: [{ name: 'g', kind: 4 }] })
    const fallback = { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }
    expect(toCompletionItem({ label: 'log', kind: 2 }, fallback, enums)).toMatchObject({ label: 'log', kind: 0, insertText: 'log', range: fallback })
    expect(toCompletionItem({ label: 'z', kind: 99, textEdit: { range: r, newText: 'zz' } }, fallback, enums)).toMatchObject({ kind: 18, insertText: 'zz', range: toMonacoRange(r) })
  })
})
