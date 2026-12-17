/**
 * `hyper skills` — live inventory and inspection; packaged export and install.
 *
 *   hyper skills                  inventory table: name, description, commands
 *   hyper skills list | ls        alias of bare `hyper skills`
 *   hyper skills <name-or-prefix> print the skill body markdown (like cat);
 *                               more positionals read more skills in one command
 *   hyper skills get <name-or-prefix> <artifact-path> [--dest PATH]
 *                               fetch one declared artifact (live, sha256-verified)
 *   hyper skills export <dir>     write every bundled skill as <dir>/<name>/SKILL.md
 *   hyper skills install <agent-id> [--dir PATH]
 *
 * export is offline by design: skill data is read from <pkg>/skills/*.json,
 * so it never touches ctx.client() and works with no API key.
 *
 * get is live by design: a skill's artifact manifest comes from the same
 * backend document as its markdown, the body is fetched once as raw bytes,
 * its sha256 is verified against that manifest, and only then does anything
 * touch the destination: a temp sibling file, fsync, atomic rename. The
 * bytes are written exactly as served, and a body that starts with `#!`
 * lands executable. The default destination /tmp/hypercli-skills/<skill>/<rel>
 * is staging, not storage — in hosted pods /tmp is wiped per restart and
 * sits outside the synced home.
 *
 * install is the fused convenience of the documented two-step:
 *   hyper skills export /tmp/sk
 *   hyper agents exec <id> -- mkdir -p <skills-dir>/<name>
 *   hyper agents cp /tmp/sk/<name>/SKILL.md <id>:<skills-dir>/<name>/SKILL.md
 *
 * Two path forms are needed because of today's SDK surface:
 *   - Deployments.cpTo is file-only and sync-root-relative (the Reef file
 *     API rejects absolute paths), so each SKILL.md is pushed individually
 *     under the relative target dir;
 *   - Deployments.exec has no cwd option, so the mkdir -p argv carries the
 *     absolute path (agent sync root + relative dir).
 * The sync root comes from the agent's launchConfig.sync_root when set,
 * else the runtime default (/home/node for openclaw/coding runtimes,
 * /home/hermes for hermes-agent; ts-sdk agents.ts:142/311/1364).
 *
 * Local duplication note: resolveAgentRef/api/describeFailure/onePositional/
 * str are small copies of the agents.ts helpers, which are not exported;
 * keep them in step with cli/src/commands/agents.ts.
 */

import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  APIError,
  PersonaError,
  assertPersonaId,
  type Agent,
  type CatalogSkillDocument,
  type Deployments,
} from '@hypercli.com/sdk';
import { FULL_UUID, parseCommandArgs, type ParsedCommand } from '../core/argv.js';
import { canonicalRuntimeName } from './agents.js';
import { CliError, UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import { getSkill, listSkills, type BundledSkill } from '../core/skills-runtime.js';
import type { CommandContext } from '../core/types.js';

export const name = 'skills';
export const summary = 'List and inspect live skills, or export and install the packaged snapshot.';
export const usage = [
  'hyper skills [--persona <id>] [--json]',
  'hyper skills ls|list [--persona <id>] [--json]',
  'hyper skills <name-or-prefix> [<name-or-prefix>…] [--json]',
  'hyper skills get <name-or-prefix> <artifact-path> [--dest PATH] [--json]',
  'hyper skills export <dir> [--json]',
  'hyper skills install <agent-id> [--dir PATH] [--json]',
  '',
  'inject the bundled skills into an agent manually:',
  '  hyper skills export /tmp/sk',
  '  hyper agents exec <id> -- mkdir -p <skills-dir>/<name>',
  '  hyper agents cp /tmp/sk/<name>/SKILL.md <id>:<skills-dir>/<name>/SKILL.md',
];

/** Cap on the COMMANDS column; DESCRIPTION takes the remaining terminal width. */
const COMMANDS_MAX = 44;
const DESCRIPTION_MIN = 16;

/**
 * Verified runtime -> skills directory mapping. Paths are relative to the
 * agent sync root (the Reef file API rejects absolute paths). Evidence:
 *   openclaw_acp: hypercli-agent-images/openclaw/init.sh:5,12
 *     (STATE_DIR=$HOME/.openclaw, OPENCLAW_SKILLS_DIR=$STATE_DIR/skills)
 *   hermes_acp: hypercli-agent-images/hermes-agent/entrypoint.sh:7,14 and
 *     Dockerfile (`ENV HERMES_HOME=/home/hermes/.hermes`, dir ${HERMES_HOME}/skills)
 *   opencode: hypercli-agent-images/coding/init.sh:18,66-72 seeds
 *     $HOME/.agents/skills; opencode loads global ~/.agents/skills/<name>/SKILL.md
 *     (https://opencode.ai/docs/skills/, discovery section)
 *   buzz-agent: coding/init.sh:48-62 installs its skill into .agents/skills
 *   goose: canonical global skills root is ~/.agents/skills with project
 *     discovery over <cwd>/.goose|claude|agents/skills
 *     (upstream crates/goose/src/skills/mod.rs global_skills_dir and the
 *     "Installed skills" help text; bare ~/.goose/skills is not listed)
 *   codex, claude-code: coding/init.sh:74-83 mirrors .codex/.claude skills
 * kimi-code, pi and generic have no verified default: they require --dir.
 */
const SKILLS_DIR_BY_RUNTIME: Readonly<Record<string, string>> = {
  openclaw_acp: '.openclaw/skills',
  hermes_acp: '.hermes/skills',
  opencode: '.agents/skills',
  'buzz-agent': '.agents/skills',
  goose: '.agents/skills',
  codex: '.codex/skills',
  'claude-code': '.claude/skills',
};

/**
 * Default sync root per runtime (ts-sdk agents.ts ACP_RUNTIME_TABLE). Coding
 * runtimes and openclaw_acp live under /home/node; hermes_acp under
 * /home/hermes. launchConfig.sync_root wins when the agent was launched
 * with an explicit root.
 */
const SYNC_ROOT_BY_RUNTIME: Readonly<Record<string, string>> = {
  openclaw_acp: '/home/node',
  hermes_acp: '/home/hermes',
  opencode: '/home/node',
  'buzz-agent': '/home/node',
  codex: '/home/node',
  'claude-code': '/home/node',
  goose: '/home/node',
  'kimi-code': '/home/node',
  pi: '/home/node',
};

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function printHelp(): void {
  process.stdout.write(`${renderGroupHelp({ name, summary, usage, run })}\n`);
}

function displayMarkdown(markdown: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return normalized;
  const end = normalized.indexOf('\n---', 4);
  if (end === -1) return normalized;
  return normalized.slice(end + '\n---'.length).replace(/^\n+/, '');
}

// ---------------------------------------------------------------------------
// shared argv/error helpers (local copies of the unexported agents.ts set)
// ---------------------------------------------------------------------------

function onePositional(parsed: ParsedCommand, what: string): string {
  if (parsed.positionals.length === 0) throw new UsageError(`missing ${what}`);
  if (parsed.positionals.length > 1) {
    throw new UsageError(`unexpected extra arguments: ${parsed.positionals.slice(1).join(' ')}`);
  }
  return parsed.positionals[0];
}

function str(parsed: ParsedCommand, key: string): string | undefined {
  const value = parsed.values[key];
  return typeof value === 'string' ? value : undefined;
}

function describeFailure(err: unknown): string {
  if (err instanceof APIError) return `HTTP ${err.statusCode}: ${err.detail}`;
  return err instanceof Error ? err.message : String(err);
}

/** Wrap one SDK call: UsageError/CliError pass through, everything else -> CliError. */
async function api<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(`${what} failed: ${describeFailure(err)}`);
  }
}

function shortId(id: string): string {
  return id.length > 12 ? id.slice(0, 12) : id;
}

/**
 * Resolve a user-typed <id> reference to a full agent id (exact, then
 * unambiguous prefix over id/name/handle/hostname). Ambiguity lists
 * candidates as a UsageError; no match is a CliError.
 */
async function resolveAgentRef(d: Deployments, ref: string): Promise<string> {
  const raw = String(ref ?? '').trim();
  if (!raw) throw new UsageError('missing agent id. See hyper skills install --help.');
  if (FULL_UUID.test(raw)) return raw;

  const agents = await api('list agents', () => d.list());
  const fields = (a: Agent): string[] =>
    [a.id, a.name, a.handle, a.hostname].filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );

  const exact = agents.filter((a) => fields(a).some((v) => v === raw));
  if (exact.length === 1) return exact[0].id;

  const matches =
    exact.length > 1 ? exact : agents.filter((a) => fields(a).some((v) => v.startsWith(raw)));
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) {
    const lines = matches
      .slice(0, 10)
      .map((a) => `  ${a.id}  ${a.name ?? ''}  ${a.state}`)
      .join('\n');
    throw new UsageError(`ambiguous agent reference '${raw}':\n${lines}`);
  }
  throw new CliError(`no agent matches '${raw}'`);
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

function yamlListItem(value: string): string {
  if (
    value.length === 0 ||
    /^[\s\-[\]{\},&*#?|<>=!%@`'"]/.test(value) ||
    /:\s/.test(value) ||
    /[\r\n]/.test(value) ||
    value.trim() !== value
  ) {
    return JSON.stringify(value);
  }
  return value;
}

/** Synthesize a valid SKILL.md (YAML frontmatter + Markdown body) from one bundled record. */
function renderSkillExport(skill: BundledSkill): string {
  const lines: string[] = [
    '---',
    `name: ${skill.name}`,
    'description: >',
    `  ${skill.description.replace(/\s+/g, ' ').trim()}`,
    `version: ${skill.version ?? 1}`,
    `firstrun: ${skill.firstrun ? 'true' : 'false'}`,
  ];
  if (skill.persona !== undefined) {
    lines.push(`persona: ${skill.persona}`);
  }
  if (skill.related_skills && skill.related_skills.length > 0) {
    lines.push('related_skills:');
    for (const related of skill.related_skills) {
      lines.push(`  - ${related}`);
    }
  }
  if (skill.commands.length === 0) {
    lines.push('commands: []');
  } else {
    lines.push('commands:');
    for (const command of skill.commands) {
      lines.push(`  - ${yamlListItem(command)}`);
    }
  }
  if (skill.artifacts && skill.artifacts.length > 0) {
    lines.push('artifacts:');
    for (const artifact of skill.artifacts) {
      lines.push(`  - hyper skills get ${skill.name} ${artifact.name}`);
    }
  }
  lines.push('---');
  const body = displayMarkdown(skill.markdown).replace(/\r\n/g, '\n').replace(/\s+$/, '');
  return `${lines.join('\n')}\n\n${body}\n`;
}

/**
 * Write every bundled skill as <dir>/<name>/SKILL.md with synthesized YAML
 * frontmatter and the Markdown body. Directories are created as needed and
 * existing SKILL.md files are overwritten; unrelated files in <dir> are left
 * alone. Returns the written file paths in display order.
 */
function exportSkills(dir: string): string[] {
  if (existsSync(dir) && !statSync(dir).isDirectory()) {
    throw new CliError(`export target exists and is not a directory: ${dir}`);
  }
  const written: string[] = [];
  for (const entry of listSkills()) {
    const skill = getSkill(entry.name);
    const skillDir = join(dir, skill.name);
    mkdirSync(skillDir, { recursive: true });
    const file = join(skillDir, 'SKILL.md');
    writeFileSync(file, renderSkillExport(skill), 'utf8');
    written.push(file);
  }
  return written;
}

async function cmdExport(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args);
  if (parsed.help) return printHelp();
  const dir = onePositional(parsed, 'target directory (hyper skills export <dir>)');

  const written = exportSkills(dir);
  const names = listSkills().map((s) => s.name);
  for (const file of written) ctx.output.info(`wrote ${file}`);
  ctx.output.result(
    { dir, skills: names },
    recordLabelValue([
      ['dir', dir],
      ['skills', names.join(', ')],
    ]),
  );
}

/** Label/value block: two columns, labels left-padded. */
function recordLabelValue(rows: ReadonlyArray<readonly [string, string]>): string {
  const width = Math.max(0, ...rows.map(([key]) => key.length));
  return rows.map(([key, value]) => `${key.padEnd(width)}  ${value}`.trimEnd()).join('\n');
}

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

interface InstallTarget {
  /** Sync-root-relative dir for cpTo (the Reef file API rejects absolute paths). */
  rel: string;
  /** Absolute dir for the exec mkdir -p argv (exec has no cwd option). */
  absolute: string;
}

/** The agent's sync root: launchConfig.sync_root when set, else the runtime default. */
function agentSyncRoot(agent: Agent): string | null {
  const configured = agent.launchConfig?.sync_root;
  if (typeof configured === 'string' && configured.trim()) {
    return configured.trim().replace(/\/+$/, '');
  }
  return SYNC_ROOT_BY_RUNTIME[canonicalRuntimeName(agent.runtime ?? '').toLowerCase()] ?? null;
}

function resolveInstallTarget(agent: Agent, dirOption: string | undefined): InstallTarget {
  const runtime = (agent.runtime ?? '').toLowerCase();
  const syncRoot = agentSyncRoot(agent);

  let rel: string;
  if (dirOption === undefined) {
    const mapped = SKILLS_DIR_BY_RUNTIME[canonicalRuntimeName(runtime)];
    if (mapped === undefined) {
      throw new UsageError(
        `no verified default skills directory for runtime '${agent.runtime ?? 'unknown'}' — ` +
          'pass --dir <path> (sync-root-relative, or absolute under the sync root)',
      );
    }
    rel = mapped;
  } else {
    const cleaned = dirOption.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
    if (cleaned.startsWith('/')) {
      if (syncRoot === null) {
        throw new UsageError('cannot verify the sync root of this agent. See hyper skills --help.');
      }
      if (cleaned !== syncRoot && !cleaned.startsWith(`${syncRoot}/`)) {
        throw new UsageError(
          `--dir must stay inside the agent sync root ${syncRoot} (got '${dirOption}')`,
        );
      }
      rel = cleaned.slice(syncRoot.length).replace(/^\/+/, '');
    } else {
      rel = cleaned;
    }
  }

  if (!rel || rel.split('/').some((segment) => segment === '' || segment === '..')) {
    throw new UsageError(`--dir must be a clean path inside the sync root (got '${dirOption ?? ''}')`);
  }
  if (syncRoot === null) {
    throw new UsageError(
      `cannot determine the sync root of this ${agent.runtime ?? 'unknown'} agent — ` +
        'install manually: hyper skills export /tmp/sk && hyper agents exec <id> -- mkdir -p <dir> && hyper agents cp ...',
    );
  }
  return { rel, absolute: `${syncRoot}/${rel}` };
}

async function cmdInstall(ctx: CommandContext, args: string[]): Promise<void> {
  const parsed = parseCommandArgs(args, { dir: { type: 'string' } });
  if (parsed.help) return printHelp();
  const ref = onePositional(parsed, 'agent id');
  const dirOption = str(parsed, 'dir');

  const client = await ctx.client();
  const d = client.deployments;
  const id = await resolveAgentRef(d, ref);
  const agent = await api('get agent', () => d.get(id));
  const target = resolveInstallTarget(agent, dirOption);

  const names = listSkills().map((s) => s.name);
  if (names.length === 0) {
    throw new CliError('no skills bundled — regenerate the committed projection with the mono skills service (services/hypercli-skills/project_bundle.py)');
  }

  const tmp = mkdtempSync(join(tmpdir(), 'hyper-skills-'));
  try {
    exportSkills(tmp);
    ctx.output.info(`creating ${target.absolute} on ${shortId(id)}`);
    const mkdir = await api('mkdir on agent', () =>
      d.exec(id, ['mkdir', '-p', ...names.map((n) => `${target.absolute}/${n}`)], { timeout: 30 }),
    );
    if (mkdir.exitCode !== 0) {
      const detail = (mkdir.stderr || mkdir.stdout).trim();
      throw new CliError(`mkdir on agent failed (exit ${mkdir.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    for (const skillName of names) {
      const relPath = `${target.rel}/${skillName}/SKILL.md`;
      await api('copy up', () => d.cpTo(id, join(tmp, skillName, 'SKILL.md'), relPath));
      ctx.output.info(`pushed ${shortId(id)}:${relPath}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  ctx.output.result(
    { agent_id: id, runtime: agent.runtime, dir: target.rel, skills: names },
    `installed ${names.length} skill(s) into ${shortId(id)}:${target.absolute}`,
  );
}

// ---------------------------------------------------------------------------
// get
// ---------------------------------------------------------------------------

/** Default staging root for fetched artifacts (see usage header: /tmp is
 * wiped per restart in agent pods, staging not storage). */
const DEFAULT_DEST_ROOT = '/tmp/hypercli-skills';

/** `/` plus the first directory below it (e.g. `/tmp`): root-owned system
 *  paths, and the only ancestors of an absolute path that may legitimately
 *  be symlinks (macOS resolves /tmp to /private/tmp). */
function systemRoot(target: string): string {
  const [anchor, top] = target.split(sep);
  return join(anchor || sep, top ?? '');
}

/** Refuse to write through symlinked path components: a hostile local user
 *  (or a stale /tmp race) must not be able to plant the destination. Only
 *  `trusted` and the components above it are taken as given; every component
 *  below it, the staging root included, must be real. A `trusted` that is not
 *  an ancestor of the target grants nothing: the whole path is then checked. */
export function assertNoSymlinkedAncestors(target: string, trusted: string = systemRoot(target)): void {
  const parts = target.split(sep);
  const trustedParts = trusted.split(sep);
  const isAncestor = trustedParts.every((part, index) => parts[index] === part);
  let current = isAncestor ? trusted : parts[0] || sep;
  for (let index = isAncestor ? trustedParts.length : 1; index < parts.length; index += 1) {
    current = join(current, parts[index]);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      return; // First missing component is where we create cleanly.
    }
    if (stat.isSymbolicLink()) {
      if (index === parts.length - 1) {
        throw new CliError(`refusing to overwrite a symlink: ${current}`);
      }
      throw new CliError(`refusing to write through a symlinked directory: ${current}`);
    }
    if (index < parts.length - 1 && !stat.isDirectory()) {
      throw new CliError(`destination parent is not a directory: ${current}`);
    }
    if (index === parts.length - 1 && stat.isDirectory()) {
      throw new CliError(`destination exists and is a directory: ${current}`);
    }
  }
}

/** `#!` in the first two bytes: the kernel runs the file through its own shebang. */
function startsWithShebang(bytes: Uint8Array): boolean {
  return bytes[0] === 0x23 && bytes[1] === 0x21;
}

/**
 * Write the verified bytes: temp sibling, fsync, atomic rename; no partials.
 * A body that starts with `#!` lands executable (0755) so a skill can run it
 * by path; anything else is a plain 0644 file. `ownedRoot` is the staging
 * root the CLI created the destination under, if any: it is created
 * owner-only (0700) and keeps its mode when it already exists; the
 * directories below it are 0755.
 */
function writeArtifact(bytes: Uint8Array, dest: string, ownedRoot?: string): void {
  const mode = startsWithShebang(bytes) ? 0o755 : 0o644;
  const temporary = `${dest}.tmp-${process.pid}-${Math.floor(Math.random() * 1e9).toString(36)}`;
  let fd: number | undefined;
  try {
    if (ownedRoot !== undefined) mkdirSync(ownedRoot, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
    fd = openSync(temporary, 'wx', mode);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, dest);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Cleanup is best-effort; the failure below is what matters.
    }
    throw error instanceof CliError ? error : new CliError(`could not write ${dest}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function cmdGet(ctx: CommandContext, args: string[], options: RunOptions): Promise<void> {
  const parsed = parseCommandArgs(args, { dest: { type: 'string' } });
  if (parsed.help) return printHelp();
  if (parsed.positionals.length !== 2) {
    throw new UsageError('usage: hyper skills get <name-or-prefix> <artifact-path> [--dest PATH] [--json]');
  }
  const [skillRef, artifactRef] = parsed.positionals;
  const destOption = str(parsed, 'dest');
  if (destOption !== undefined && (!isAbsolute(destOption) || destOption.endsWith('/'))) {
    throw new UsageError('--dest must be an absolute file path');
  }

  const client = await ctx.client();
  // One live resolution: the Backend resolves the (possibly prefixed) name
  // and the same document carries the artifact manifest we verify against.
  const document = await api('read skill', () => client.skills.get(skillRef));

  const manifest = document.artifacts ?? [];
  if (manifest.length === 0) {
    throw new CliError(`skill '${document.name}' declares no artifacts`);
  }
  const artifact = manifest.find((entry) => entry.name === artifactRef);
  if (artifact === undefined) {
    const names = manifest.map((entry) => entry.name).join(', ');
    throw new CliError(`unknown artifact '${artifactRef}' for skill '${document.name}'. Available: ${names}`);
  }

  const { bytes, sha256 } = await api('fetch artifact', () =>
    client.skills.artifact(document.name, artifact.name));
  // Hash and classify exactly the bytes that will be written. The backend
  // enforces the catalog's per-artifact size cap before anything reaches us.
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (artifact.sha256 !== digest || (artifact.bytes !== undefined && artifact.bytes !== bytes.byteLength)) {
    throw new CliError(
      `artifact '${artifact.name}' failed verification ` +
        `(expected sha256 ${artifact.sha256}, received ${digest}, nothing written)`,
    );
  }
  if (sha256 !== undefined && sha256 !== digest) {
    throw new CliError(`artifact '${artifact.name}' transport digest mismatch (${sha256} vs ${digest}); nothing written`);
  }

  const destRoot = options.destRoot ?? DEFAULT_DEST_ROOT;
  const dest = resolve(destOption ?? join(destRoot, document.name, artifact.name));
  assertNoSymlinkedAncestors(dest);
  writeArtifact(bytes, dest, destOption === undefined ? destRoot : undefined);
  ctx.output.info(`verified sha256 ${digest.slice(0, 16)}…`);
  ctx.output.result(
    { skill: document.name, artifact: artifact.name, sha256: digest, bytes: bytes.byteLength, path: dest },
    `wrote ${dest} (${bytes.byteLength} bytes, sha256 verified)`,
  );
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

/** Per-call `get` overrides; the defaults are the documented behaviour. */
interface RunOptions {
  /** Staging root for a fetch without --dest. Tests point it at a temp dir. */
  destRoot?: string;
}

function skillMetadataHeader(skill: CatalogSkillDocument): string {
  const parts = [`version: ${skill.version}`, `firstrun: ${skill.firstrun}`];
  if (skill.persona !== undefined) parts.push(`persona: ${skill.persona}`);
  if (skill.related_skills.length > 0) parts.push(`related_skills: ${skill.related_skills.join(', ')}`);
  if (skill.artifacts && skill.artifacts.length > 0) {
    parts.push(`artifacts: ${skill.artifacts.map((entry) => entry.name).join(', ')}`);
  }
  return `[${parts.join(' | ')}]\n\n`;
}

export async function run(ctx: CommandContext, args: string[], options: RunOptions = {}): Promise<void> {
  const [subcommand, ...rest] = args;
  if (subcommand === 'export') return cmdExport(ctx, rest);
  if (subcommand === 'install') return cmdInstall(ctx, rest);
  if (subcommand === 'get') return cmdGet(ctx, rest, options);

  const parsed = parseCommandArgs(args, { persona: { type: 'string' } });
  if (parsed.help) {
    printHelp();
    return;
  }

  const [target, ...extra] = parsed.positionals;
  const personaOption = str(parsed, 'persona');

  if (!target || target === 'list' || target === 'ls') {
    if (extra.length > 0) {
      throw new UsageError(`unexpected extra arguments: ${extra.join(' ')}`);
    }
    let persona: string | undefined;
    if (personaOption !== undefined) {
      try {
        persona = assertPersonaId(personaOption);
      } catch (err) {
        if (err instanceof PersonaError) throw new UsageError(`${err.code}: ${err.message}`);
        throw err;
      }
    }
    const { skills } = await api('list skills', async () =>
      (await ctx.client()).skills.list(persona === undefined ? {} : { persona }));
    const width = (process.stdout.columns ?? 80) >= 40 ? (process.stdout.columns ?? 80) : 80;
    const nameWidth = Math.max('NAME'.length, ...skills.map((s) => s.name.length));
    let commandsWidth = Math.min(
      COMMANDS_MAX,
      Math.max('COMMANDS'.length, ...skills.map((s) => s.commands.join(', ').length)),
    );
    let descriptionWidth = width - nameWidth - commandsWidth - 4;
    if (descriptionWidth < DESCRIPTION_MIN) {
      descriptionWidth = DESCRIPTION_MIN;
      commandsWidth = Math.max('COMMANDS'.length, width - nameWidth - descriptionWidth - 4);
    }
    const commandCells = skills.map((s) => truncate(s.commands.join(', '), commandsWidth));
    ctx.output.result(
      skills.map((s) => ({
        name: s.name,
        description: s.description,
        commands: s.commands,
        version: s.version,
        firstrun: s.firstrun,
        related_skills: s.related_skills,
        ...(s.persona !== undefined ? { persona: s.persona } : {}),
        ...(s.tools !== undefined ? { tools: s.tools } : {}),
        ...(s.firstrun_path !== undefined ? { firstrun_path: s.firstrun_path } : {}),
        ...(s.sha256 !== undefined ? { sha256: s.sha256 } : {}),
        ...(s.bytes !== undefined ? { bytes: s.bytes } : {}),
      })),
      {
        columns: ['NAME', 'DESCRIPTION', 'COMMANDS'],
        rows: skills.map((s, i) => [
          s.name,
          truncate(s.description, descriptionWidth),
          commandCells[i],
        ]),
      },
    );
    return;
  }

  if (personaOption !== undefined) {
    throw new UsageError('--persona is only supported when listing skills');
  }

  // One or more skill reads in one command: sequential live reads, the same
  // record shape per skill as the single-name form (the batch is the CLI
  // twin of the MCP `names` read).
  const documents: CatalogSkillDocument[] = [];
  for (const ref of [target, ...extra]) {
    documents.push(await api('inspect skill', async () => (await ctx.client()).skills.get(ref)));
  }
  const recordJson = (skill: CatalogSkillDocument) => ({
    name: skill.name,
    description: skill.description,
    commands: skill.commands,
    version: skill.version,
    firstrun: skill.firstrun,
    related_skills: skill.related_skills,
    ...(skill.persona !== undefined ? { persona: skill.persona } : {}),
    ...(skill.tools !== undefined ? { tools: skill.tools } : {}),
    ...(skill.firstrun_path !== undefined ? { firstrun_path: skill.firstrun_path } : {}),
    ...(skill.sha256 !== undefined ? { sha256: skill.sha256 } : {}),
    ...(skill.bytes !== undefined ? { bytes: skill.bytes } : {}),
    markdown: skill.markdown,
    ...(skill.artifacts && skill.artifacts.length > 0 ? { artifacts: skill.artifacts } : {}),
  });
  const display = (skill: CatalogSkillDocument): string =>
    `${skillMetadataHeader(skill)}${displayMarkdown(skill.markdown)}`;
  if (documents.length === 1) {
    ctx.output.result(recordJson(documents[0]), display(documents[0]));
    return;
  }
  ctx.output.result(documents.map(recordJson), documents.map(display).join('\n'));
}
