// Yuri IDE's Monaco theme, built from Yuri's design tokens (styles/base.css) at runtime so the editor
// never holds a colour of its own. Pure: the caller passes a token reader.

export interface IdeMonacoTheme { base: 'vs-dark'; inherit: true; rules: []; colors: Record<string, string> }

const FALLBACK: Record<string, string> = {
  '--bg': '#1a1917', '--panel': '#211f1d', '--panel2': '#272421', '--ink': '#e9e3d8', '--mut': '#928c81', '--dim': '#6f6a61',
  '--acc': '#dd8a6a', '--line': '#322f2b', '--line2': '#3c3833', '--good': '#9cc7a4', '--warn': '#d8b07a', '--danger': '#d98a8a',
}

export function themeFromTokens(get: (name: string) => string): IdeMonacoTheme {
  const t = (name: string): string => {
    const v = get(name).trim()
    return /^#[0-9a-f]{6}$/i.test(v) ? v : FALLBACK[name]!
  }
  return {
    base: 'vs-dark', inherit: true, rules: [],
    colors: {
      'editor.background': t('--bg'), 'editor.foreground': t('--ink'),
      'editorLineNumber.foreground': t('--dim'), 'editorLineNumber.activeForeground': t('--mut'),
      'editorGutter.background': t('--bg'), 'editor.lineHighlightBackground': t('--panel2'),
      'editor.selectionBackground': `${t('--acc')}40`, 'editor.inactiveSelectionBackground': `${t('--line2')}80`,
      'editorCursor.foreground': t('--acc'), 'editorWidget.background': t('--panel'), 'editorWidget.border': t('--line2'),
      'editorHoverWidget.background': t('--panel'), 'editorHoverWidget.border': t('--line2'),
      'editorSuggestWidget.background': t('--panel'), 'editorSuggestWidget.border': t('--line2'), 'editorSuggestWidget.selectedBackground': t('--panel2'),
      'editorIndentGuide.background1': t('--line'), 'editorIndentGuide.activeBackground1': t('--line2'),
      'scrollbarSlider.background': `${t('--dim')}55`, 'scrollbarSlider.hoverBackground': `${t('--dim')}88`, 'scrollbarSlider.activeBackground': `${t('--dim')}aa`,
      'editorError.foreground': t('--danger'), 'editorWarning.foreground': t('--warn'),
      'diffEditor.insertedTextBackground': `${t('--good')}22`, 'diffEditor.removedTextBackground': `${t('--danger')}22`,
      'diffEditor.insertedLineBackground': `${t('--good')}14`, 'diffEditor.removedLineBackground': `${t('--danger')}14`,
    },
  }
}

export const IDE_MONACO_THEME = 'yuri-ide'
