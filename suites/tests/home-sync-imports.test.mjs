import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// home-sync.yml's pcs job runs suites/release/home-sync.mjs from a _ci checkout with no
// node_modules (it installs nothing), so everything home-sync.mjs imports statically, at any
// depth, must be node's own or our files: a package import fails it with ERR_MODULE_NOT_FOUND
// before any PC is reached (pipeline-templates#347 broke it so, through deliver.mjs → release.mjs).
const here = path.dirname(fileURLToPath(import.meta.url));
const staticImports = file => [...fs.readFileSync(file, 'utf8').matchAll(/^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm)].map(m => m[1]);

test("home-sync.mjs's static imports, at any depth, are node's own or files of ours", () => {
  const seen = new Set(), packages = [];
  const walk = file => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of staticImports(file)) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) { walk(path.resolve(path.dirname(file), spec)); continue; }
      packages.push(`${path.relative(path.join(here, '..'), file)} imports ${spec}`);
    }
  };
  walk(path.join(here, '..', 'release', 'home-sync.mjs'));
  assert.deepEqual(packages, []);
});
