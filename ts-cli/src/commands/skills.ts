/**
 * `hyper skills` — live inventory, inspection and verified artifact downloads.
 *
 *   hyper skills                  inventory table: name, description, commands
 *   hyper skills list | ls        alias of bare `hyper skills`
 *   hyper skills <name-or-prefix> print the skill body markdown (like cat);
 *                               more positionals read more skills in one command
 *   hyper skills get <name-or-prefix> <artifact-path> [--dest PATH]
 *                               fetch one declared artifact (live, sha256-verified)
 *
 * get is live by design: a skill's artifact manifest comes from the same
 * backend document as its markdown, the body is fetched once as raw bytes,
 * its sha256 is verified against that manifest, and only then does anything
 * touch the destination: a temp sibling file, fsync, atomic rename. The
 * bytes are written exactly as served, and a body that starts with `#!`
 * lands executable. The default destination /tmp/hypercli-skills/<skill>/<rel>
 * is staging, not storage — in hosted pods /tmp is wiped per restart and
 * sits outside the synced home.
 */

import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  APIError,
  PersonaError,
  assertPersonaId,
  type CatalogSkill,
  type CatalogSkillDocument,
} from '@hypercli.com/sdk';
import { parseCommandArgs, type ParsedCommand } from '../core/argv.js';
import { CliError, UsageError } from '../core/errors.js';
import { renderGroupHelp } from '../core/help.js';
import type { CommandContext } from '../core/types.js';

export const name = 'skills';
export const summary = 'List and inspect live skills and fetch verified artifacts from the API.';
export const usage = [
  'hyper skills [--persona <id>] [--json]',
  'hyper skills ls|list [--persona <id>] [--json]',
  'hyper skills <name-or-prefix> [<name-or-prefix>…] [--json]',
  'hyper skills get <name-or-prefix> <artifact-path> [--dest PATH] [--json]',
];

/** Cap on the COMMANDS column; DESCRIPTION takes the remaining terminal width. */
const COMMANDS_MAX = 44;
const DESCRIPTION_MIN = 16;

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

function skillMetadataJson(skill: CatalogSkill) {
  return {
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
  };
}

export async function run(ctx: CommandContext, args: string[], options: RunOptions = {}): Promise<void> {
  const [subcommand, ...rest] = args;
  if (subcommand === 'get') return cmdGet(ctx, rest, options);

  const parsed = parseCommandArgs(args, { persona: { type: 'string' } });
  if (parsed.help) {
    printHelp();
    return;
  }

  const [target, ...extra] = parsed.positionals;
  if (target === 'export' || target === 'install') throw new UsageError('unsupported skills command');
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
      skills.map(skillMetadataJson),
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
  // record shape per skill as the single-name form (unlike the MCP `names`
  // read there is no name cap, and the command fails on the first failure).
  const documents: CatalogSkillDocument[] = [];
  for (const ref of [target, ...extra]) {
    documents.push(await api('inspect skill', async () => (await ctx.client()).skills.get(ref)));
  }
  const recordJson = (skill: CatalogSkillDocument) => ({
    ...skillMetadataJson(skill),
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
