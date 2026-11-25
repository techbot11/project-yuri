// Yuri IDE: which Monaco language a file is, and which ones a language server covers
// (the daemon's ide/lsp/specs.ts: gopls, typescript-language-server, jdtls).

const BY_EXT: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', jsonc: 'json', md: 'markdown', mdx: 'markdown', css: 'css', scss: 'scss', less: 'less',
  html: 'html', htm: 'html', xml: 'xml', svg: 'xml', yml: 'yaml', yaml: 'yaml', go: 'go', java: 'java',
  kt: 'kotlin', kts: 'kotlin', py: 'python', rs: 'rust', rb: 'ruby', php: 'php', swift: 'swift', c: 'c', h: 'c',
  cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', sh: 'shell', bash: 'shell', zsh: 'shell', sql: 'sql',
  toml: 'ini', ini: 'ini', graphql: 'graphql', gql: 'graphql', dart: 'dart', lua: 'lua', r: 'r', scala: 'scala',
  proto: 'proto', tf: 'hcl', hcl: 'hcl',
}
const BY_NAME: Record<string, string> = { dockerfile: 'dockerfile', makefile: 'plaintext', '.gitignore': 'plaintext' }

export function languageFor(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  if (BY_NAME[base]) return BY_NAME[base]!
  const dot = base.lastIndexOf('.')
  return dot > 0 ? BY_EXT[base.slice(dot + 1)] ?? 'plaintext' : 'plaintext'
}

export const LSP_LANGUAGES: readonly string[] = ['typescript', 'javascript', 'go', 'java']
export const isLspLanguage = (languageId: string): boolean => LSP_LANGUAGES.includes(languageId)

/** The languageId a server expects in didOpen (JSX files need the react variants). */
export function lspDocumentLanguage(path: string, languageId: string): string {
  if (path.endsWith('.tsx')) return 'typescriptreact'
  if (path.endsWith('.jsx')) return 'javascriptreact'
  return languageId
}
