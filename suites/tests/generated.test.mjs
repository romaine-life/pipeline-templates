import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {generator} from '../layout.mjs';
import {releasePlan} from '../release/plan.mjs';
import {settings} from '../release/inputs.mjs';
import {fingerprint, generate} from '../generated/generate.mjs';
import {resolve} from '../topics.mjs';

const project = (extra = '') => `[project]\nname = "beat-model"\nversion = "0"\n${extra}\n[tool.pipeline-templates]\ngenerate = "generate.py"\n`;
const reader = files => file => files[file] ?? null;

test('a Python project names the script that makes the generated files, and its lock their platform', () => {
  const files = {'model/pyproject.toml': project(`[tool.uv]\nenvironments = ["sys_platform == 'win32'"]\n`), 'model/generate.py': ''};
  assert.deepEqual(generator(Object.keys(files), reader(files)), {project: 'model', script: 'generate.py', runner: 'windows-latest'});
  const linux = {'pyproject.toml': project(`[tool.uv]\nenvironments = ["sys_platform == 'win32'", "sys_platform == 'linux'"]\n`), 'generate.py': ''};
  assert.deepEqual(generator(Object.keys(linux), reader(linux)), {project: '.', script: 'generate.py', runner: 'ubuntu-latest'});
  const none = {'pyproject.toml': '[project]\nname = "x"\n'};
  assert.equal(generator(Object.keys(none), reader(none)), undefined);
  assert.equal(generator([], reader({})), undefined);
});

test('a generate setting the suites cannot run is refused', () => {
  const refused = (files, pattern) => assert.throws(() => generator(Object.keys(files), reader(files)), pattern);
  refused({'pyproject.toml': project()}, /isn't tracked/);
  refused({'pyproject.toml': '[tool.pipeline-templates]\ngenerate = "../x.py"\n'}, /repository-relative/);
  refused({'pyproject.toml': '[tool.pipeline-templates]\ngenerate = "build.sh"\n', 'build.sh': ''}, /Python script/);
  refused({'pyproject.toml': '[tool.pipeline-templates]\ngenerate = "g.py"\nrelease = true\n', 'g.py': ''}, /takes generate/);
  refused({'a/pyproject.toml': project(), 'a/generate.py': '', 'b/pyproject.toml': project(), 'b/generate.py': ''}, /more than one Python project/);
});

test('release-generated is a part built where the script runs, and its settings are the release\'s', () => {
  const cfg = resolve({suites: ['release', 'rust']}, ['release-generated', 'rust-test-windows'], 'nelsong6/music-core');
  assert.deepEqual(cfg.release.toolchains, ['generated']);
  assert.throws(() => releasePlan(cfg), /names a generate script/);
  cfg.generate = {project: 'model', script: 'generate.py', runner: 'windows-latest'};
  const plan = releasePlan(cfg);
  assert.deepEqual(plan.matrix.include, [{id: 'generated', toolchain: 'generated', target: '', features: '', noDefault: false, runner: 'windows-latest'}]);
  assert.equal(plan.local, true);
  assert.deepEqual(settings(cfg).generate, cfg.generate);
});

test('the generated files are kept by the project\'s files, and made only on their own platform', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'generated-'));
  const repo = path.join(root, 'repo'), cache = path.join(root, 'cache');
  fs.mkdirSync(path.join(repo, 'model'), {recursive: true});
  fs.writeFileSync(path.join(repo, 'model', 'generate.py'), 'print(1)\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'not the project\n');
  spawnSync('git', ['init', '-q'], {cwd: repo});
  spawnSync('git', ['add', '.'], {cwd: repo});
  const cwd = process.cwd(), saved = {CI_CACHE_ROOT: process.env.CI_CACHE_ROOT, CI_REPOSITORY: process.env.CI_REPOSITORY};
  process.chdir(repo);
  Object.assign(process.env, {CI_CACHE_ROOT: cache, CI_REPOSITORY: 'nelsong6/music-core'});
  try {
    const here = process.platform === 'win32' ? 'windows-latest' : 'ubuntu-latest', there = here === 'windows-latest' ? 'ubuntu-latest' : 'windows-latest';
    const found = {project: 'model', script: 'generate.py', runner: here};
    const key = fingerprint(found);
    fs.writeFileSync('README.md', 'changed outside the project\n');
    assert.equal(fingerprint(found), key);
    fs.writeFileSync(path.join('model', 'generate.py'), 'print(2)\n');
    assert.notEqual(fingerprint(found), key);
    fs.writeFileSync(path.join('model', 'generate.py'), 'print(1)\n');
    // Files already made for this fingerprint are used as they are, and what no run has used for
    // two weeks goes.
    const kept = path.join(cache, 'generated', 'nelsong6-music-core'), made = path.join(kept, key), stale = path.join(kept, 'stale');
    fs.mkdirSync(path.join(made, 'release'), {recursive: true});
    fs.mkdirSync(stale);
    const old = new Date(Date.now() - 15 * 24 * 3600 * 1000);
    fs.utimesSync(stale, old, old);
    assert.equal(generate({generate: found}), made);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(generate({generate: {...found, runner: there}}), undefined);
    assert.equal(generate({}), undefined);
  } finally {
    process.chdir(cwd);
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    fs.rmSync(root, {recursive: true, force: true});
  }
});
