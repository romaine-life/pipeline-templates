// Proves a change to how a repository's settings are read leaves every repository's CI as it
// was: for each entry in fleet.json, the settings the suites read at <base> (with its fleet.json)
// and in this checkout (from the topics fleet.json gives the repository, as Fleet sets them),
// and what the suites derive from them: the checks and platforms each suite runs, the
// release plan, and the release packaging settings.
//
//   node suites/tests/equivalence.mjs <base commit>
//
// Three differences are by construction and are normalised, not hidden: a test platform
// list of Linux alone, written out or left to the default, the order of a release's Rust
// targets, which only orders its build jobs, and the order of the suites, which topics don't keep.
// An entry's nas and applier, which no suite reads, became topics (PIPT-78) and are dropped too.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {capture, templates} from '../lib.mjs';
import {config, fleet, suiteNames} from '../config.mjs';
import {checkVariants} from '../fingerprints.mjs';
import {releasePlan} from '../release/plan.mjs';
import {testPlatforms} from '../inputs.mjs';
import {settings as packaging} from '../release/inputs.mjs';

const base = process.argv[2];
if (!base) throw new Error('equivalence.mjs <base commit>');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'equivalence-'));
try {
  const sha = capture('git', ['-C', templates, 'rev-parse', '--verify', `${base}^{commit}`]);
  capture('git', ['-C', templates, 'archive', '--format=tar', '-o', path.join(dir, 'base.tar'), sha, 'fleet.json', 'suites']);
  capture('tar', ['-xf', 'base.tar'], {cwd: dir});
  fs.symlinkSync(path.join(templates, 'suites', 'node_modules'), path.join(dir, 'suites', 'node_modules'), 'junction');
  // No repository's files are here: each side reads none, so what follows from them is the same.
  const checkout = '{files: [], read: () => null}';
  // The base's settings, from its own code in a process of their own.
  const script = `import {config, fleet} from ${JSON.stringify(pathToFileURL(path.join(dir, 'suites', 'config.mjs')).href)};
    const repos = fleet(${JSON.stringify(path.join(dir, 'fleet.json'))});
    const settle = f => { try { return f(); } catch (error) { return {throws: error.message}; } };
    console.log(JSON.stringify(Object.fromEntries(Object.keys(repos).map(repo => [repo, settle(() => config(repo, repos, repos[repo].topics || [], ${checkout}))]))));`;
  const old = JSON.parse(capture(process.execPath, ['--input-type=module', '-e', script], {cwd: dir}));
  const newRepos = fleet();
  assert.deepEqual(Object.keys(newRepos).sort(), Object.keys(old).sort(), 'the same repositories are listed');

  const normal = cfg => {
    const value = structuredClone(cfg);
    delete value.topics;
    delete value.nas;
    delete value.applier;
    for (const tool of ['go', 'rust', 'cmake', 'dotnet', 'python']) {
      if (JSON.stringify(value[tool]?.platforms) === '["ubuntu-latest"]') delete value[tool].platforms;
    }
    value.suites?.sort();
    value.release?.rustTargets?.sort((a, b) => a.target.localeCompare(b.target));
    for (const [key, section] of Object.entries(value)) if (section && typeof section === 'object' && !Array.isArray(section) && !Object.keys(section).length) delete value[key];
    return value;
  };
  const derived = cfg => {
    const plan = (() => { try { return releasePlan(cfg); } catch (error) { return `throws: ${error.message}`; } })();
    if (plan.matrix) plan.matrix.include.sort((a, b) => a.id.localeCompare(b.id));
    return {
      checks: Object.fromEntries(suiteNames.map(suite => [suite, checkVariants(suite, cfg).map(check => check.key)])),
      platforms: Object.fromEntries(['go', 'rust', 'cmake', 'dotnet', 'python'].map(suite => [suite, testPlatforms(suite, cfg, () => true)])),
      plan: cfg.release ? plan : null,
      packaging: normal(packaging(cfg)),
    };
  };
  let same = 0;
  const differ = [];
  for (const repo of Object.keys(old).sort()) {
    const entry = newRepos[repo], was = old[repo];
    let now;
    try { now = JSON.parse(JSON.stringify(config(repo, [...entry.suites.map(suite => `ci-${suite}`), ...(entry.topics || [])], {files: [], read: () => null}))); } catch (error) { now = {throws: error.message}; }
    try {
      if (was.throws || now.throws) { assert.deepEqual(now, was); same++; continue; }
      assert.deepEqual(normal(now), normal(was));
      assert.deepEqual(derived(now), derived(was));
      same++;
    } catch (error) { differ.push(`${repo}: ${error.message}`); }
  }
  console.log(`${same} of ${Object.keys(old).length} repositories run with the same settings at ${sha.slice(0, 12)} and here`);
  for (const line of differ) console.log(line);
  if (differ.length) process.exitCode = 1;
} finally { fs.rmSync(dir, {recursive: true, force: true}); }
