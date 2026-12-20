import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const source = readFileSync(join(ROOT, 'skills/hyper-proxy-browser-use/SKILL.md'), 'utf8');
const generated = JSON.parse(readFileSync(join(ROOT, 'ts-cli/skills/hyper-proxy-browser-use.json'), 'utf8')) as { markdown: string };

/** The Markdown body of a SKILL.md source, without its YAML frontmatter block.
 * The bundled projection publishes exactly this body; the frontmatter's
 * metadata travels as structured fields instead. */
function bodyOf(skillMd: string): string {
  const lines = skillMd.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') return skillMd;
  const closing = lines.indexOf('---', 1);
  return lines.slice(closing + 1).join('\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd() + '\n';
}

describe('host browser guidance', () => {
  it('does not mistake Chrome approval-mode discovery refusal for a relay failure', () => {
    expect(source).toContain('`/json/version`, with an empty 404');
    expect(source).toContain('not evidence that Chrome or the relay is broken');
    expect(source).toContain("direct `/devtools/browser` WebSocket");
    expect(source).toContain('relay ready; browser MCP unavailable');
    expect(source).toContain('never registers browser');
    expect(source).not.toContain('Verify `/json/version`');
    expect(source).not.toContain('cdp-web-browsing');
  });

  it('keeps the committed CLI projection byte-identical to the frontmatter-free body', () => {
    expect(generated.markdown).toBe(bodyOf(source));
    expect(generated.markdown.startsWith('---')).toBe(false);
  });
});
