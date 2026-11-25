// apps/daemon/src/ide/scripts.ts
//
// The "Run Script…" palette's list for a project: package.json scripts under the project's package manager
// (npm / pnpm / yarn / bun, or the project's override), Go (launch configs, Makefile targets, standard
// tasks) and Java (Maven or Gradle, wrapper when present, under the JDK the project asks for). Each entry is
// a shell command line the user runs in a terminal of their own; nothing here runs anything.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IdeProjectScripts, IdeScript } from '@yuri/shared-types';
import { tokenizeArgs } from './agents/core';

type Pm = 'npm' | 'pnpm' | 'yarn' | 'bun';
export interface Jdk { home: string; major: number }
export interface ScriptOptions { packageManagerOverride?: Pm | null; jdks?: Jdk[] }

const readText = (p: string): string | null => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const exists = (dir: string, f: string) => fs.existsSync(path.join(dir, f));

// ── shell + launch.json helpers ──

export const shq = (v: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);

/** JSON with comments and trailing commas (VS Code's launch.json) → plain JSON text. */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\') { out += next ?? ''; i += 2; continue; }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i += 1; continue; }
    if (ch === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i += 1; continue; }
    if (ch === '/' && next === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1; i += 2; continue; }
    out += ch;
    i += 1;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

const substitute = (v: string, root: string): string => v
  .replace(/\$\{workspaceFolder\}|\$\{workspaceRoot\}/g, root).replace(/\$\{workspaceFolderBasename\}/g, path.basename(root))
  .replace(/\$\{pathSeparator\}|\$\{\/\}/g, '/').replace(/\$\{userHome\}/g, os.homedir());
const substituteDeep = (v: unknown, root: string): unknown => {
  if (typeof v === 'string') return substitute(v, root);
  if (Array.isArray(v)) return v.map((x) => substituteDeep(x, root));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substituteDeep(x, root)]));
  return v;
};
const unresolved = (v: unknown): boolean => {
  if (typeof v === 'string') return /\$\{[^}]+\}/.test(v);
  if (Array.isArray(v)) return v.some(unresolved);
  if (v && typeof v === 'object') return Object.values(v).some(unresolved);
  return false;
};

type LaunchConfig = Record<string, unknown> & { name: string };

/** `launch` configurations of the given types from `.vscode/launch.json`, variables substituted. */
function readLaunchConfigs(root: string, types: string[]): LaunchConfig[] {
  const raw = readText(path.join(root, '.vscode', 'launch.json'));
  if (!raw) return [];
  let parsed: any;
  try { parsed = JSON.parse(stripJsonc(raw)); } catch { return []; }
  if (!Array.isArray(parsed?.configurations)) return [];
  const out: LaunchConfig[] = [];
  const seen = new Set<string>();
  for (const c of parsed.configurations) {
    if (!c || typeof c !== 'object' || typeof c.name !== 'string' || !c.name.trim()) continue;
    if (typeof c.type !== 'string' || !types.includes(c.type) || (c.request !== undefined && c.request !== 'launch')) continue;
    const name = c.name.trim();
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ ...(substituteDeep(c, root) as object), name });
  }
  return out;
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' && v.trim() ? [v.trim()] : []);
const displayPath = (root: string, target: string): string => {
  if (!path.isAbsolute(target)) return target;
  const rel = path.relative(root, target);
  return rel.startsWith('..') || path.isAbsolute(rel) ? target : rel ? `./${rel}` : '.';
};
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const envAssignment = (name: string, value: string) => `${name}=${shq(value)}`;

interface LaunchEnv { assignments: string[]; envFiles: string[]; cwd?: string; before?: string[] }
function launchEnv(c: LaunchConfig, root: string): LaunchEnv {
  const assignments: string[] = [];
  if (c.env && typeof c.env === 'object') {
    for (const [k, v] of Object.entries(c.env as object)) {
      if (ENV_NAME.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) assignments.push(envAssignment(k, String(v)));
    }
  }
  const cwd = typeof c.cwd === 'string' && c.cwd.trim() && c.cwd !== root ? c.cwd : undefined;
  return { assignments, envFiles: asList(c.envFile), ...(cwd ? { cwd } : {}) };
}

function wrapCommand(command: string, env: LaunchEnv): string {
  const before = env.before ?? [];
  if (!env.envFiles.length && !env.cwd && !before.length) return env.assignments.length ? `env ${env.assignments.join(' ')} ${command}` : command;
  const steps: string[] = [];
  if (env.cwd) steps.push(`cd ${shq(env.cwd)} || exit 1`);
  for (const f of env.envFiles) { const p = f.includes('/') ? f : `./${f}`; steps.push(`if [ -f ${shq(p)} ]; then set -a; . ${shq(p)}; set +a; fi`); }
  if (env.assignments.length) steps.push(`export ${env.assignments.join(' ')}`);
  for (const s of before) steps.push(`${s} || exit 1`);
  steps.push(`exec ${command}`);
  return `sh -c ${shq(steps.join('; '))}`;
}

const mergeByName = (first: IdeScript[], rest: IdeScript[]): IdeScript[] => {
  const taken = new Set<string>();
  return [...first, ...rest].filter((t) => (taken.has(t.name) ? false : (taken.add(t.name), true)));
};

// ── node ──

function detectPackageManager(root: string): Pm {
  if (exists(root, 'pnpm-lock.yaml')) return 'pnpm';
  if (exists(root, 'yarn.lock')) return 'yarn';
  if (exists(root, 'bun.lockb') || exists(root, 'bun.lock')) return 'bun';
  return 'npm';
}
const runScript = (pm: Pm, name: string): string => (pm === 'yarn' ? `yarn ${shq(name)}` : `${pm} run ${shq(name)}`);

function nodeScripts(root: string, o: ScriptOptions): IdeProjectScripts | null {
  const raw = readText(path.join(root, 'package.json'));
  if (raw === null) return null;
  let pkg: any;
  try { pkg = JSON.parse(raw); } catch { return null; }
  const detected = detectPackageManager(root);
  const pm = o.packageManagerOverride ?? detected;
  const scripts = Object.entries((pkg?.scripts ?? {}) as Record<string, unknown>)
    .filter(([, c]) => typeof c === 'string' && c.length > 0).map(([name]) => ({ name, command: runScript(pm, name) }));
  return {
    kind: 'nodejs', scripts, install: { label: `Install (${pm})`, command: `${pm} install` },
    clean: { label: 'Clean node_modules', command: 'rm -rf node_modules && echo "node_modules removed"' },
    packageManager: pm, detectedPackageManager: detected,
  };
}

// ── go ──

const GO_TASKS: IdeScript[] = [
  { name: 'run', command: 'go run ./...' }, { name: 'build', command: 'go build ./...' },
  { name: 'test', command: 'go test ./...' }, { name: 'vet', command: 'go vet ./...' },
];

function makefileTargets(root: string): IdeScript[] {
  const text = readText(path.join(root, 'Makefile'));
  if (!text) return [];
  const out: IdeScript[] = [];
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    const m = /^([a-zA-Z][a-zA-Z0-9_.-]*)\s*:(?!=)/.exec(line);
    if (!m || m[1]!.includes('%') || seen.has(m[1]!)) continue;
    seen.add(m[1]!);
    out.push({ name: m[1]!, command: `make ${m[1]}` });
  }
  return out;
}

function goScripts(root: string): IdeProjectScripts | null {
  if (!exists(root, 'go.mod')) return null;
  // A string value is split like a shell would split simple quoting, then every word is quoted: never raw shell.
  const flagList = (v: unknown) => (Array.isArray(v) ? asList(v) : asList(v).flatMap((x) => tokenizeArgs(x))).map(shq);
  const launch = readLaunchConfigs(root, ['go']).flatMap((c): IdeScript[] => {
    if (unresolved(c)) return [];
    const mode = typeof c.mode === 'string' ? c.mode : 'auto';
    if (!['auto', 'debug', 'test'].includes(mode)) return [];
    const program = typeof c.program === 'string' && c.program.trim() ? displayPath(root, c.program.trim()) : '.';
    const command = ['go', mode === 'test' ? 'test' : 'run', ...flagList(c.buildFlags), shq(program), ...flagList(c.args)].join(' ');
    return [{ name: c.name, command: wrapCommand(command, launchEnv(c, root)) }];
  });
  return {
    kind: 'go', scripts: mergeByName([...launch, ...makefileTargets(root)], GO_TASKS),
    install: { label: 'go mod download', command: 'go mod download' }, clean: { label: 'go clean', command: 'go clean ./...' },
  };
}

// ── java ──

const toMajor = (v: string): number | null => {
  const m = /^(?:1\.)?(\d+)/.exec(v.trim());
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** The Java major version the project asks for (version files, then pom, then Gradle), or null. */
function requiredJavaMajor(root: string): number | null {
  const jv = readText(path.join(root, '.java-version'));
  if (jv) { const m = toMajor(jv.replace(/^[^\d]*/, '')); if (m) return m; }
  const sdk = /^\s*java\s*=\s*(\S+)/m.exec(readText(path.join(root, '.sdkmanrc')) ?? '');
  if (sdk) { const m = toMajor(sdk[1]!); if (m) return m; }
  const tv = /^\s*java\s+(\S+)/m.exec(readText(path.join(root, '.tool-versions')) ?? '');
  if (tv) { const m = toMajor(tv[1]!.replace(/^[^\d]*/, '')); if (m) return m; }
  const pom = readText(path.join(root, 'pom.xml'));
  if (pom) {
    for (const prop of ['maven.compiler.release', 'java.version', 'maven.compiler.source', 'maven.compiler.target']) {
      const tag = prop.replace(/\./g, '\\.');
      const m = new RegExp(`<${tag}>\\s*([^<$\\s]+)\\s*</${tag}>`).exec(pom);
      const major = m ? toMajor(m[1]!) : null;
      if (major) return major;
    }
  }
  for (const f of ['build.gradle', 'build.gradle.kts']) {
    const g = readText(path.join(root, f));
    if (!g) continue;
    const tc = /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/.exec(g);
    if (tc) return Number(tc[1]);
    const compat = /sourceCompatibility\s*=?\s*['"]?(?:JavaVersion\.VERSION_)?(\d+(?:[._]\d+)?)/.exec(g);
    const major = compat ? toMajor(compat[1]!.replace('_', '.')) : null;
    if (major) return major;
  }
  return null;
}

const subdirs = (dir: string): string[] => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => path.join(dir, e.name)); } catch { return []; }
};

let jdkCache: { at: number; jdks: Jdk[] } | null = null;
/** JDKs installed in the usual places (macOS bundles, Homebrew, sdkman, jenv, asdf, mise), cached 30 s. */
export function installedJdks(): Jdk[] {
  if (jdkCache && Date.now() - jdkCache.at < 30_000) return jdkCache.jdks;
  const home = os.homedir();
  const cands = [
    ...[...subdirs('/Library/Java/JavaVirtualMachines'), ...subdirs(path.join(home, 'Library/Java/JavaVirtualMachines'))].map((b) => path.join(b, 'Contents', 'Home')),
    ...['/opt/homebrew/opt', '/usr/local/opt'].flatMap(subdirs).filter((d) => /\/openjdk(@[\d.]+)?$/.test(d)).map((d) => path.join(d, 'libexec', 'openjdk.jdk', 'Contents', 'Home')),
    ...[path.join(home, '.sdkman/candidates/java'), path.join(home, '.jenv/versions'), path.join(home, '.asdf/installs/java'), path.join(home, '.local/share/mise/installs/java')].flatMap(subdirs),
  ];
  const jdks: Jdk[] = [];
  for (const c of new Set(cands)) {
    if (!fs.existsSync(path.join(c, 'bin', 'java'))) continue;
    const m = /^JAVA_VERSION="?([^"\n]+)"?/m.exec(readText(path.join(c, 'release')) ?? '');
    const major = m ? toMajor(m[1]!) : null;
    if (major) jdks.push({ home: c, major });
  }
  jdkCache = { at: Date.now(), jdks };
  return jdks;
}

function springBootVersion(pom: string): [number, number] | null {
  const m = /<artifactId>spring-boot-starter-parent<\/artifactId>\s*<version>\s*(\d+)\.(\d+)/.exec(pom);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

function moduleFor(root: string, pom: string, projectName: unknown): string | null {
  if (typeof projectName !== 'string' || !projectName.trim()) return null;
  for (const [, mod] of pom.matchAll(/<module>\s*([^<\s]+)\s*<\/module>/g)) {
    const modPom = (readText(path.join(root, mod!, 'pom.xml')) ?? '').replace(/<parent>[\s\S]*?<\/parent>/, '');
    if (/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(modPom)?.[1] === projectName.trim()) return mod!;
  }
  return null;
}

type Built = { command: string; extraEnv: string[]; before?: string[] } | null;

function mavenLaunch(root: string, mvn: string, c: LaunchConfig): Built {
  const rootPom = readText(path.join(root, 'pom.xml')) ?? '';
  const mainClass = typeof c.mainClass === 'string' ? c.mainClass.trim() : '';
  const args = asList(c.args).join(' ').trim();
  const vmArgs = asList(c.vmArgs).join(' ').trim();
  const mod = moduleFor(root, rootPom, c.projectName);
  const base = [mvn, ...(mod ? ['-pl', shq(mod)] : [])];
  const modPom = mod ? readText(path.join(root, mod, 'pom.xml')) ?? '' : '';
  const before = mod ? [`${mvn} -pl ${shq(mod)} -am install -DskipTests`] : [];
  if (`${modPom}\n${rootPom}`.includes('spring-boot-maven-plugin')) {
    const v = springBootVersion(modPom) ?? springBootVersion(rootPom);
    const legacy = v !== null && v[0] < 2;
    const comma = v !== null && (legacy || (v[0] === 2 && v[1] < 2));
    const prefix = legacy ? 'run' : 'spring-boot.run';
    const parts = [...base, 'spring-boot:run'];
    if (mainClass) parts.push(legacy ? `-Dstart-class=${shq(mainClass)}` : `-Dspring-boot.run.main-class=${shq(mainClass)}`);
    if (args) parts.push(`-D${prefix}.arguments=${shq(comma ? args.split(/\s+/).join(',') : args)}`);
    if (vmArgs) parts.push(`-D${prefix}.jvmArguments=${shq(vmArgs)}`);
    return { command: parts.join(' '), extraEnv: [], before };
  }
  if (!mainClass) return null;
  const parts = [...base, 'compile', 'exec:java', `-Dexec.mainClass=${shq(mainClass)}`];
  if (args) parts.push(`-Dexec.args=${shq(args)}`);
  return { command: parts.join(' '), extraEnv: vmArgs ? [envAssignment('MAVEN_OPTS', vmArgs)] : [], before };
}

function gradleLaunch(gradle: string, c: LaunchConfig): Built {
  const args = asList(c.args).join(' ').trim();
  const vmArgs = asList(c.vmArgs).join(' ').trim();
  return { command: [gradle, 'bootRun', ...(args ? [`--args=${shq(args)}`] : [])].join(' '), extraEnv: vmArgs ? [envAssignment('JAVA_TOOL_OPTIONS', vmArgs)] : [] };
}

function javaScripts(root: string, o: ScriptOptions): IdeProjectScripts | null {
  const maven = exists(root, 'pom.xml');
  if (!maven && !exists(root, 'build.gradle') && !exists(root, 'build.gradle.kts')) return null;
  const major = requiredJavaMajor(root);
  const runtime = major ? { major, home: (o.jdks ?? installedJdks()).find((j) => j.major === major)?.home ?? null } : null;
  const jdk = runtime?.home ? [envAssignment('JAVA_HOME', runtime.home), `PATH=${shq(path.join(runtime.home, 'bin'))}:"$PATH"`] : [];
  const underJdk = (cmd: string) => wrapCommand(cmd, { assignments: jdk, envFiles: [] });
  const standard = (t: IdeScript[]) => t.map((x) => ({ ...x, command: underJdk(x.command) }));
  const launch = (build: (c: LaunchConfig) => Built) => readLaunchConfigs(root, ['java']).flatMap((c): IdeScript[] => {
    if (unresolved(c)) return [];
    const b = build(c);
    if (!b) return [];
    const env = launchEnv(c, root);
    return [{ name: c.name, command: wrapCommand(b.command, { ...env, assignments: [...jdk, ...b.extraEnv, ...env.assignments], ...(b.before ? { before: b.before } : {}) }) }];
  });
  const info = runtime ? { label: `Java ${runtime.major}`, ...(runtime.home ? { detail: runtime.home } : { missing: true }) } : undefined;
  if (maven) {
    const mvn = exists(root, 'mvnw') ? './mvnw' : 'mvn';
    return {
      kind: 'java', ...(info ? { runtime: info } : {}),
      scripts: mergeByName(launch((c) => mavenLaunch(root, mvn, c)), standard([
        { name: 'run', command: `${mvn} spring-boot:run` }, { name: 'compile', command: `${mvn} compile` }, { name: 'test', command: `${mvn} test` },
        { name: 'package', command: `${mvn} package` }, { name: 'verify', command: `${mvn} verify` },
      ])),
      install: { label: 'mvn install', command: underJdk(`${mvn} install -DskipTests`) }, clean: { label: 'mvn clean', command: underJdk(`${mvn} clean`) },
    };
  }
  const gradle = exists(root, 'gradlew') ? './gradlew' : 'gradle';
  return {
    kind: 'java', ...(info ? { runtime: info } : {}),
    scripts: mergeByName(launch((c) => gradleLaunch(gradle, c)), standard([
      { name: 'bootRun', command: `${gradle} bootRun` }, { name: 'build', command: `${gradle} build` },
      { name: 'test', command: `${gradle} test` }, { name: 'assemble', command: `${gradle} assemble` },
    ])),
    install: { label: 'gradle build', command: underJdk(`${gradle} build -x test`) }, clean: { label: 'gradle clean', command: underJdk(`${gradle} clean`) },
  };
}

/** The first matching kind (node, then Go, then Java), or null when the folder is none of them. */
export function readProjectScripts(root: string, o: ScriptOptions = {}): IdeProjectScripts | null {
  if (exists(root, 'package.json')) return nodeScripts(root, o);
  return goScripts(root) ?? javaScripts(root, o);
}
