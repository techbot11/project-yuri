# Yuri IDE — Phase 2 (the editor) Implementation Plan

> **For agentic workers:** Implemented natively by Claude in this session (the opencode CLI stalled on every Phase 1
> task, see the build log), task by task with TDD, one commit per reviewed task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Give Yuri IDE the reference app's editor: a file tree with file actions, Monaco with save and dirty state,
search in files, a symbol index with quick open, LSP (TypeScript, Go, Java) with diagnostics, a per-folder Changes
panel with diffs, and tabbed panes for sessions, files and diffs.

**Architecture:** Everything that touches disk, git, `rg` or a language server lives in the daemon
(`apps/daemon/src/ide/{fs,gitignore,search,symbols,editor,editor-contract}.ts`, `ide/git/*`, `ide/lsp/*`), reached
over the existing WS contract (`ide_*` requests answered by `ide_result`). Language servers are daemon children (they
are cheap to restart; they do not need the session host). The renderer is the LSP client: Monaco providers call
`ide_lsp_request`, diagnostics arrive as `ide_lsp_diagnostics`. Moving to the Trash is the only Electron action
(`ide-trash` IPC); the daemon resolves and checks the path first.

**Tech Stack:** TypeScript, Node, `ignore`, `vscode-jsonrpc`, ripgrep (`rg`, user-installed, JS fallback), git;
React 19 + zustand, `monaco-editor` + `@monaco-editor/react`, `dockview-react`, vitest.

**Spec:** `docs/superpowers/specs/2026-11-24-yuri-ide-design.md` (§2 "Editor", §5.2, §5.7, §5.9, §6 phase 2).
Conventions as in `docs/superpowers/plans/2026-11-24-yuri-ide-phase-1.md` (reference-build layout, naming gate).

**Reference regions** (`~/Projects/yuri-ide-reference/app-out/`): main `src/main/{fs-explorer,fs-search,gitignore,
symbol-index,git}.ts`, `src/main/lsp/{install,connection,specs,registry,manager}.ts`, `src/main/git-worktree.ts`
(`addWorktree` only); renderer `src/renderer/src/{bootstrap/monaco-setup,bootstrap/lsp/*,components/files-panel/*,
components/sidebar/files/*,components/quick-open/*,components/git-panel/{ChangesSection,StagedSection,FileRow,
buildFileTree}.tsx,components/{FileViewerPanel,DiffViewerPanel,FileDiffTab},git-panel/DiffView,workspace/*}`.

## Global Constraints

- The reference app's name/author/bundle id appear nowhere (theme ids, comments, exclude-file lines included). Gate:
  `git grep -n -i -F -f ~/Projects/yuri-ide-reference/forbidden-names.txt` prints nothing before every commit.
- Exact pins (`pnpm --filter <pkg> add -E`): daemon `ignore@7.0.5`, `vscode-jsonrpc@8.2.1`; desktop-ui
  `monaco-editor@0.55.1` (the reference's), `@monaco-editor/react@4.7.0`, `dockview-react@6.3.0`,
  `@xterm/addon-search@0.16.0`, `@xterm/addon-web-links@0.12.0`.
- Language servers are pinned too (org rule: never float): `gopls@v0.20.0`; `typescript-language-server@5.1.3` +
  `typescript@5.9.3` installed with `npm install --ignore-scripts --prefix ~/.yuri/ide/lsp/typescript`; jdtls
  `https://download.eclipse.org/jdtls/milestones/1.50.0/jdt-language-server-1.50.0-202509041425.tar.gz`, sha256
  `3292c5c33888f95ab0ff718e777ee94ff5496b8635a23a8844b876ee090ebdea` checked before extracting. A server already on
  PATH (`gopls`, `typescript-language-server`) is used as is.
- Writes only inside a registered project root (or its worktree projects): `clampToRoot` on the joined path AND the
  realpath of the parent directory inside the realpath of the root (a symlink must not lead a write out).
- git and rg run with argv arrays (`execFile`/`spawn`, never a shell string), paths after `--`.
- LSP: the renderer may only send `textDocument/{didOpen,didChange,didClose,didSave}` notifications and
  `textDocument/{definition,hover,references,documentSymbol,completion}` requests; everything else is refused.
- Every spawned child (LSP, rg, git, npm, go) gets `ideChildEnv()` (no `YURI_*` except `YURI_IDE_*`, no `GEMINI_*`,
  no `GOOGLE_API_KEY`).
- No new Gemini calls. Dark only; colours only from `styles/base.css` tokens (Monaco's theme reads them at runtime).
- Checks per touched package: `typecheck` → `test` → `build`; rebuild `@yuri/shared-types` before the daemon.

## Review Focus

1. A symlink inside the project pointing outside it, used as the target of write/rename/create/copy/import → refused
   with "Path is outside the project root" (Task 1 test `refuses a write through a symlinked folder`).
2. Deleting the project root, `/` or the home folder through the Trash IPC → refused in both daemon and main (Task 1
   test `trashTarget refuses the root`; Task 5 test `trash guard`).
3. A file path starting with `-` sent to git (`-rf`, `--output=x`) → treated as a path (after `--`), never an option
   (Task 3 test `stages a file named like an option`).
4. Saving a file that changed on disk since it was opened (an agent edited it) → the save is refused with
   "Changed on disk" unless forced (Task 1 test `write refuses a stale mtime`; Task 7 shows Reload / Overwrite).
5. A renderer asking the LSP manager for `workspace/executeCommand` or any method off the allowlist → refused, no
   server spawned (Task 4 test `refuses methods off the allowlist`).

---

### Task 1: Dependencies, shared types, gitignore and the file explorer (daemon)

**Files:**
- Modify: `apps/daemon/package.json` (deps), `packages/shared-types/src/ide.ts`
- Create: `apps/daemon/src/ide/gitignore.ts`, `apps/daemon/src/ide/fs.ts`, `apps/daemon/src/ide/fs.test.ts`

**Interfaces — Produces (shared-types):**
```ts
export interface IdeDirEntry { name: string; path: string; kind: 'dir' | 'file' | 'symlink'; ignored?: boolean }
export type IdeFileRead =
  | { path: string; kind: 'text'; size: number; mtimeMs: number; content: string }
  | { path: string; kind: 'binary' | 'too-large'; size: number }
  | { path: string; kind: 'error'; error: string };
export type IdeFsResult = { ok: true; path?: string; size?: number; mtimeMs?: number } | { ok: false; error: string; code?: 'stale' };
export interface IdeSearchOptions { caseSensitive?: boolean; wholeWord?: boolean; include?: string[]; exclude?: string[] }
export interface IdeSearchMatch { path: string; line: number; column: number; snippet: string }
export type IdeSymbolKind = 'function' | 'class' | 'interface' | 'type' | 'enum' | 'const';
export interface IdeSymbol { name: string; kind: IdeSymbolKind; path: string; line: number; col: number }
export interface IdeGitFile { path: string; oldPath?: string; index: string | null; worktree: string | null; untracked: boolean; staged: boolean; isDir?: boolean }
export interface IdeGitStatus { enabled: boolean; branch: string | null; upstream: string | null; hasRemote: boolean; ahead: number; behind: number; files: IdeGitFile[] }
export interface IdeFileVersions { original: string | null; modified: string | null }
export type IdeLspState = 'idle' | 'installing' | 'starting' | 'ready' | 'unavailable' | 'error';
export interface IdeLspStatus { projectId: string; languageId: string; state: IdeLspState; detail?: string }
```
**Produces (daemon):** `gitignore.ts`: `loadIgnoreChain(root, relDir): Promise<IgnoreFrame[]>`,
`loadDirIgnore(root, relDir)`, `isIgnored(frames, rel, isDir): boolean` (port; `.git/info/exclude` via the common
dir). `fs.ts`: `class IdeFiles` with `listAll(root, max = 50_000): Promise<string[]>` (30 s cache + recursive
`fs.watch` debounce 400 ms, skips `.git .worktree node_modules .next .turbo .cache .parcel-cache .vite coverage`),
`readDir(root, rel): Promise<IdeDirEntry[]>` (dirs first, `ignored` flag), `readFile(root, rel): Promise<IdeFileRead>`
(2 MB cap, NUL in first 8 kB = binary), `writeFile(root, rel, content, expectMtimeMs?): Promise<IdeFsResult>`
(stale → `{ok:false, code:'stale', error:'Changed on disk'}`), `rename(root, from, to)`, `createFile(root, parent,
name)`, `createDir(root, parent, name)`, `copy(root, from, toParent, newName?)` (unique "name 2.ext", refuses a folder
into itself), `importExternal(root, parent, absSource)`, `trashTarget(root, rel): {ok:true; path:string} | {ok:false; error}`
(refuses the root), `markStale(root)`, `forget(root)`, `closeAll()`. All errors are the reference's strings.

- [ ] Step 1: add deps (`pnpm --filter @yuri/daemon add -E ignore@7.0.5 vscode-jsonrpc@8.2.1`), the types above.
- [ ] Step 2: write `fs.test.ts` (temp dir via `mkdtemp`): `readDir lists dirs first and flags ignored entries`
  (`.gitignore` `dist/` → `dist` ignored), `listAll skips node_modules and gitignored files`, `readFile flags binary
  and too-large`, `create/rename/copy/import round trip` (copy of `a.ts` → `a 2.ts`), `refuses paths outside the root`
  (`../x`), `refuses a write through a symlinked folder`, `write refuses a stale mtime`, `trashTarget refuses the root`.
- [ ] Step 3: run `pnpm --filter @yuri/daemon exec vitest run src/ide/fs.test.ts` → FAIL; implement; → PASS.
- [ ] Step 4: build shared-types; commit `feat(ide): file explorer and gitignore in the daemon`.

### Task 2: Search in files and the symbol index (daemon)

**Files:** Create `apps/daemon/src/ide/search.ts`, `search.test.ts`, `symbols.ts`, `symbols.test.ts`.

**Interfaces:** Consumes `IdeFiles.listAll`. Produces `searchInFiles(root, query, opts, d: {files: IdeFiles; rg?:
string | null}): Promise<IdeSearchMatch[]>` (query < 2 chars → `[]`; rg `--json --fixed-strings --no-messages
--max-count 5 --max-filesize 2M` + globs, killed at 200 results; JS scan when `rg` is null or fails, 16 workers),
`globToRegex(p): RegExp`, `matchesGlob(rel, p)`; `parseSymbols(text, rel, patterns): IdeSymbol[]`,
`patternsFor(path)`, `listSymbols(root, files: IdeFiles): Promise<IdeSymbol[]>` (mtime cache, 5,000 entries,
1.5 MB cap), `clearSymbolsUnder(root)`. Patterns: TS/JS, Python, Go, Rust as the reference.

- [ ] Tests: `finds fixed-string matches with line, column and snippet` (run twice: `rg: null` and the real `rg` when
  `findExecutable('rg')` exists, else skipped), `honours include/exclude globs and whole word`, `caps per file at 5`;
  `parses TS functions, classes, interfaces, types, enums and consts with line/col`, `parses Go funcs incl. methods`,
  `listSymbols reuses the cache until mtime changes`.
- [ ] FAIL → implement → PASS; commit `feat(ide): search in files and symbol index`.

### Task 3: Git status, diffs and worktree creation (daemon)

**Files:** Create `apps/daemon/src/ide/git/git.ts`, `git.test.ts`, `worktree.ts`, `worktree.test.ts`.

**Interfaces:** Produces `runGit(cwd, args, {allowFailure?})` (execFile, `GIT_TERMINAL_PROMPT=0`, 16 MB buffer,
child env), `parseStatusZ(raw): IdeGitFile[]`, `getStatus(root): Promise<IdeGitStatus>` (in-flight dedupe),
`stage(root, paths)`, `unstage(root, paths)` (`restore --staged`), `discard(root, paths)` (`checkout --` then
`clean -f --`), `fileVersions(root, rel, staged): Promise<IdeFileVersions>` (working: index vs disk, falling back to
HEAD; staged: HEAD vs index). Every path goes through `clampToRoot` (relative form) and after `--`.
`worktree.ts`: `addWorktree(root, name): Promise<{ok:true; path; branch} | {ok:false; error}>` — `name` must match
`/^[A-Za-z0-9._-]{1,60}$/`, creates `<root>/.worktree/<name>` on new branch `<name>`, adds `/.worktree/` to the
common dir's `info/exclude` with the comment `# yuri-ide: linked worktrees created in-repo`.

- [ ] Tests (temp repo, `git init -b main`, one commit): `parses porcelain -z incl. renames and untracked`,
  `status reports branch and files`, `stage/unstage/discard`, `stages a file named like an option` (`-rf.txt`),
  `fileVersions: working, staged and new files`, `refuses paths outside the root`;
  `addWorktree creates the folder, branch and exclude line`, `addWorktree refuses a bad name`.
- [ ] FAIL → implement → PASS; commit `feat(ide): git status, diffs and worktree creation`.

### Task 4: Language servers (daemon)

**Files:** Create `apps/daemon/src/ide/lsp/{install,specs,connection,manager}.ts`, `lsp/manager.test.ts`,
`lsp/__fixtures__/fake-server.cjs` (a minimal stdio LSP: answers `initialize`, publishes one diagnostic on
`didOpen`, answers `textDocument/hover`).

**Interfaces:** `install.ts`: `which(bin)` (wraps `findExecutable`), `runCommand(cmd, args, {cwd?})`,
`downloadVerified(url, dest, sha256)`, `extractTarGz`, `findByPrefix`. `specs.ts`: `LspAdapter {id; languageIds;
detectToolchain(): Promise<{ok:true}|{ok:false; detail}>; resolve({projectPath, dataDir, onProgress}):
Promise<{command; args; initializationOptions?}>}`, `LSP_ADAPTERS` (gopls, typescript, jdtls with the pins above).
`connection.ts`: `LspConnection` (spawn with `ideChildEnv`, `createMessageConnection`, client capabilities as the
reference, `initialize`/`initialized`, answers `workspace/configuration` with nulls, `workspace/applyEdit` with
`{applied:false}`; `dispose()` = shutdown (1 s) + exit + SIGKILL). `manager.ts`: `class IdeLsp(d: {adapters:
LspAdapter[]; lspDir: string; onStatus(s: IdeLspStatus): void; onDiagnostics(m: {projectId; languageId; uri;
diagnostics}): void})` with `ensure(projectId, root, languageId): Promise<IdeLspStatus>`, `request(projectId, root,
languageId, method, params): Promise<{ok:true; result}|{ok:false; error}>`, `notify(...)`, `shutdownProject(id)`,
`killAll()`; `LSP_REQUESTS`, `LSP_NOTIFICATIONS` allowlists checked before `ensure`.

- [ ] Tests (adapter injected: `resolve` → `{command: process.execPath, args: [fake-server.cjs]}`):
  `ensure goes installing → starting → ready`, `publishes diagnostics from the server`, `forwards hover requests`,
  `refuses methods off the allowlist` (no spawn), `unavailable when the toolchain is missing`,
  `a server that exits reports error and restarts on the next ensure`.
- [ ] FAIL → implement → PASS; commit `feat(ide): language servers with diagnostics`.

### Task 5: The editor service, its WS contract, wiring and the Trash IPC

**Files:** Create `apps/daemon/src/ide/editor.ts`, `editor-contract.ts`, `editor-contract.test.ts`; modify
`ide/ws-contract.ts` (delegate), `ide/boot.ts`, `ide/service.ts` (`removeProject` → `editor.forgetProject`,
`createWorktreeProject(projectId, name)`), `apps/desktop-ui/src/main/index.ts` + `src/preload/index.ts`.

**Interfaces:** `class IdeEditor(d: {root(projectId): string | null; files; lsp; broadcast})`. WS (UI → daemon, each
answered by `ide_result`): `ide_fs_read_dir {projectId, path}`, `ide_fs_list_files {projectId}`, `ide_fs_read_file
{projectId, path}`, `ide_fs_write_file {projectId, path, content, expectMtimeMs?}`, `ide_fs_rename {projectId, from,
to}`, `ide_fs_create_file|ide_fs_create_dir {projectId, parent, name}`, `ide_fs_copy {projectId, from, toParent,
newName?}`, `ide_fs_import {projectId, parent, source}`, `ide_fs_trash_target {projectId, path}`, `ide_fs_trashed
{projectId}`, `ide_fs_search {projectId, query, options}`, `ide_symbols_list {projectId}`, `ide_git_status
{projectId}`, `ide_git_stage|ide_git_unstage|ide_git_discard {projectId, paths}`, `ide_git_file_versions {projectId,
path, staged}`, `ide_worktree_create {projectId, name}` → `IdeProject`, `ide_lsp_ensure {projectId, languageId}`,
`ide_lsp_request {projectId, languageId, method, params}`, `ide_lsp_notify {…}`. Daemon → UI broadcasts:
`ide_lsp_status {status}`, `ide_lsp_diagnostics {projectId, languageId, uri, diagnostics}`. Unknown project →
`IdeError('not_found', 'Project not found')`. Electron: `ide-trash` (absolute, not `/`, not the home folder, ≥ 3
segments, exists → `shell.trashItem`), preload `ide.trash(p)`, `ide.pathForFile(file)` (`webUtils.getPathForFile`),
`ide.pickFiles()` (multi-select).

- [ ] Tests: `routes fs requests to the project root`, `unknown project fails not_found`, `lsp_request off the
  allowlist fails`, `worktree_create registers a child project`, `trash guard` (pure `isTrashable(p, home)` exported
  from `apps/desktop-ui/src/main/ide-trash.ts` with its own test).
- [ ] daemon + desktop-ui typecheck/test/build; commit `feat(ide): editor contract, wiring and Trash`.

### Task 6: Renderer foundation — Monaco, theme, LSP client, workspace store

**Files:** Create `renderer/lib/{ide-lang,ide-monaco,ide-lsp-convert,ide-lsp,ide-panels}.ts` (+ tests for
`ide-lang`, `ide-lsp-convert`, `ide-panels`, `ide-monaco` theme), `renderer/stores/ideWorkspace.ts`; modify
`lib/ide-types.ts` (mirror Task 1 types), `lib/ide-messages.ts` (+ `ide_lsp_status`, `ide_lsp_diagnostics` →
`ideLspBus`), `stores/ide.ts` (`lsp: Record<string, IdeLspStatus>` keyed `projectId::languageId`).

**Interfaces:** `languageFor(path): string` (monaco ids; `LSP_LANGUAGES = ['typescript','javascript','go','java']`).
`setupMonaco(): typeof monaco` (workers via Vite `?worker`, `loader.config({monaco})`, TS/JS semantic diagnostics
and language features off so the LSP is the one source, theme `yuri-ide` defined from tokens).
`themeFromTokens(get: (name) => string): monaco.editor.IStandaloneThemeData`. Convert: `toMonacoRange`,
`toLspPosition`, `toMonacoMarker`, `normalizeLocations`, `toMonacoDocumentSymbols`, `toCompletionItems`.
`registerLsp(monaco, ctxFor: (model) => {projectId, root, rel} | null)` registers definition/hover/references/
documentSymbol/completion providers and applies diagnostics as markers (owner `yuri-lsp`). Panel ids:
`sessionPanelId(id)`, `filePanelId(projectId, rel)`, `diffPanelId(projectId, rel, staged)`, `parsePanelId(id)`.
`useIdeWorkspace`: `{ dirty: Record<panelId, boolean>; open(req: OpenRequest): void; setDirty(id, v) }` with
`OpenRequest = {kind:'session'; sessionId} | {kind:'file'; projectId; path; line?; column?} | {kind:'diff'; projectId;
path; staged}` delivered to the mounted dockview through a listener.

- [ ] Tests: `languageFor maps ts/tsx/go/java/md/json and unknown → plaintext`, `converts LSP ranges (0-based) to
  Monaco (1-based) and back`, `markers keep severity`, `normalizeLocations accepts Location, Location[] and
  LocationLink[]`, `panel ids round-trip`, `theme uses the token colours`.
- [ ] Add desktop-ui deps; typecheck/test; commit `feat(ide): Monaco, LSP client and workspace panes store`.

### Task 7: Tabbed panes, the editor and the diff view

**Files:** Create `components/ide/{Workspace,EditorPanel,DiffPanel,PanelTab}.tsx`, `lib/ide-diff.ts` (+ test),
`styles/ide-editor.css`; modify `IdeShell.tsx` (centre = `Workspace`), `SessionPane.tsx` (takes `sessionId`),
`TerminalView.tsx` (search + web-links addons), `Sidebar.tsx` (opening a session opens/focuses its panel).

**Interfaces:** `Workspace` = `DockviewReact` with components `session`, `file`, `diff`, tab component `PanelTab`
(title, dirty dot, close; close of a dirty file asks "Discard unsaved changes?"). `EditorPanel {projectId, path}`:
loads via `ide_fs_read_file`, Monaco model path `file:///<root>/<path>`, ⌘S saves with `expectMtimeMs`; on `stale`
shows "Changed on disk — Reload · Overwrite"; binary / too-large show a notice; `.md` gets a Preview toggle (marked +
DOMPurify, as ChatView). `DiffPanel {projectId, path, staged}`: Monaco `DiffEditor` over `ide_git_file_versions`, a
gutter "Revert this change" per hunk (working tree only) and header buttons Stage / Unstage / Revert file.
`revertHunk(modified: string, original: string, c: {originalStart; originalEnd; modifiedStart; modifiedEnd}): string`
(1-based, `*End` 0 = empty side, Monaco `ILineChange` semantics).

- [ ] Tests: `revertHunk restores a modified block`, `… re-inserts deleted lines`, `… removes added lines`,
  `keeps the trailing newline`.
- [ ] typecheck/test/build; commit `feat(ide): tabbed panes, editor and diff view`.

### Task 8: Files view (tree, file actions, import, search) and quick open

**Files:** Create `components/ide/{FilesView,FileTree,SearchPanel,QuickOpen}.tsx`, `lib/ide-files.ts` (+ test);
modify `Sidebar.tsx` (header tabs **Sessions | Files**), `IdeShell.tsx` (⌘P quick open, ⌘⇧F focuses search).

**Interfaces:** `parentOf(rel)`, `joinRel(dir, name)`, `canPasteInto(src, destDir): boolean`, `parseGlobs(raw):
string[]` (comma-separated), `groupMatches(m: IdeSearchMatch[]): {path; matches}[]`, `fuzzyScore(q, path): number |
null`, `rankFiles(q, files, limit = 50)`, `rankSymbols(q, syms, limit = 50)`. Tree context menu (reference order):
Open · Reveal in Finder · Duplicate · Copy path · Rename · Copy · Cut · Paste · Delete · New file · New folder ·
Refresh; Delete confirms `Move "<name>" to the Trash?` / "You can restore it from the Trash later." then
`ide_fs_trash_target` → `window.yuri.ide.trash` → `ide_fs_trashed`. Dropping files from Finder (or header "Import
files…") imports via `ide_fs_import`. Search bar: "Search file contents…", Match case, Match whole word, filters
"files to include, e.g. *.ts, src/**" / "files to exclude, e.g. **/*.test.ts, dist/**", results grouped per file,
"Searching…", "No matches". Quick open (⌘P): files; prefix `@` → symbols (`ide_symbols_list`).

- [ ] Tests: `parentOf/joinRel`, `canPasteInto refuses a folder into itself`, `parseGlobs trims and drops empties`,
  `groupMatches keeps file order`, `fuzzyScore prefers basename and contiguous matches`, `rankSymbols`.
- [ ] typecheck/test/build; commit `feat(ide): files view, search and quick open`.

### Task 9: Changes panel, shared-folder warning, new worktree

**Files:** Create `components/ide/ChangesPanel.tsx`, `lib/ide-git.ts` (+ test); modify `IdeShell.tsx` (right panel),
`Sidebar.tsx` (`NewSessionDialog`).

**Interfaces:** `splitChanges(files): {staged: IdeGitFile[]; changes: IdeGitFile[]}` (a file staged AND modified
appears in both), `statusLetter(f): 'M'|'A'|'D'|'R'|'U'|'?'`, `liveSessionsIn(state, status, exited, cwd):
IdeSession[]` (unarchived sessions whose `cwd` is that folder and whose process has not exited), `worktreeName(base,
taken: string[]): string` (`<base>-2`…). Changes panel for the active session's folder (else the active project):
branch, Staged / Changes sections with Stage, Unstage, Discard (confirm), click → diff tab; refresh on focus, after
each action and every 4 s while visible; banner "N live sessions share this folder — their changes mix here" when
`liveSessionsIn(...).length > 1`. New session dialog: when the project folder already has a live session, show the
same warning and a "New worktree" option (name field, suggested by `worktreeName`) that calls `ide_worktree_create`
and starts the session in the new worktree project.

- [ ] Tests: `splitChanges`, `statusLetter`, `liveSessionsIn ignores archived and exited sessions`, `worktreeName`.
- [ ] typecheck/test/build; commit `feat(ide): Changes panel and worktree offer`.

### Task 10: Verification and docs

- [ ] Full: `pnpm typecheck`, `pnpm --filter @yuri/daemon test`, `pnpm --filter @yuri/desktop-ui test`, `pnpm build`
  (record the counts).
- [ ] `docs/TESTING-yuri-ide.md`: Phase 2 manual walk (tree actions incl. Trash and Finder import, editor save/stale,
  search, ⌘P / `@`, LSP install + diagnostics for TS/Go/Java, Changes panel + diff revert hunk, shared-folder warning
  + new worktree, tabs drag/split).
- [ ] `CLAUDE.md`: editor rows in the map and the new `ide_*` messages; build log Phase 2 rows.
- [ ] Name gate; commit `docs(ide): phase 2 testing walk, map and build log`.
