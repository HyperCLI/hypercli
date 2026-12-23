import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const source = readFileSync(join(ROOT, 'skills/hyper-proxy-browser-use/SKILL.md'), 'utf8');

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
});
