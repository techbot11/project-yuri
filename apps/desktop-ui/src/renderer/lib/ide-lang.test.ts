import { describe, expect, it } from 'vitest'
import { isLspLanguage, languageFor } from './ide-lang'
import { themeFromTokens } from './ide-monaco-theme'

describe('languageFor', () => {
  it('maps ts/tsx/go/java/md/json and unknown → plaintext', () => {
    expect(languageFor('src/a.ts')).toBe('typescript')
    expect(languageFor('App.tsx')).toBe('typescript')
    expect(languageFor('x.mjs')).toBe('javascript')
    expect(languageFor('main.go')).toBe('go')
    expect(languageFor('A.java')).toBe('java')
    expect(languageFor('README.md')).toBe('markdown')
    expect(languageFor('package.json')).toBe('json')
    expect(languageFor('Dockerfile')).toBe('dockerfile')
    expect(languageFor('LICENSE')).toBe('plaintext')
    expect(isLspLanguage('go')).toBe(true)
    expect(isLspLanguage('json')).toBe(false)
  })
})

describe('themeFromTokens', () => {
  it('uses the token colours', () => {
    const tokens: Record<string, string> = { '--bg': '#1a1917', '--panel': '#211f1d', '--panel2': '#272421', '--ink': '#e9e3d8', '--mut': '#928c81', '--dim': '#6f6a61', '--acc': '#dd8a6a', '--line': '#322f2b', '--line2': '#3c3833', '--good': '#9cc7a4', '--danger': '#d98a8a' }
    const t = themeFromTokens((n) => tokens[n] ?? '')
    expect(t.base).toBe('vs-dark')
    expect(t.colors['editor.background']).toBe('#1a1917')
    expect(t.colors['editor.foreground']).toBe('#e9e3d8')
    expect(t.colors['editorCursor.foreground']).toBe('#dd8a6a')
    expect(t.colors['diffEditor.insertedLineBackground']).toBe('#9cc7a414')
    expect(Object.values(t.colors).every((c) => /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(c))).toBe(true)
  })
})
