import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { artifactAuthoringCatalogJSON } from '../dist/artifacts.js';

const sdkRoot = fileURLToPath(new URL('..', import.meta.url));
const monoRoot = resolve(sdkRoot, '../..');
const content = artifactAuthoringCatalogJSON();
const acpRoot = resolve(monoRoot, 'acp/hyper-acp/crates/hyper-acp/src/mcp');
const outputs = [
  resolve(sdkRoot, 'generated/artifact-authoring-catalog.json'),
  // The standalone HyperCLI repository still packages/checks its own catalog.
  // A parent mono checkout additionally owns the byte-identical ACP resource.
  ...(existsSync(acpRoot) ? [resolve(acpRoot, 'artifact-authoring-catalog.json')] : []),
];
const check = process.argv.includes('--check');
let drift = false;
for (const output of outputs) {
  if (check) {
    let current;
    try { current = readFileSync(output, 'utf8'); } catch { current = undefined; }
    if (current !== content) {
      console.error(`Artifact catalog drift: ${output}`);
      drift = true;
    }
  } else {
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, content);
    console.log(`Wrote ${output}`);
  }
}
if (drift) process.exitCode = 1;
else if (check) console.log('Artifact catalog generated parity passed');
