// ordos (ATT-55): one executable whose Rust build links every Go role as one Go archive, published
// with its PDB; its in-world components release as libraries. What the suites do for that.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {config, validate} from '../config.mjs';
import {layout, rustBuildsGo, rustPublishesPdb} from '../layout.mjs';
import {releasePlan} from '../release/plan.mjs';
import {packagingInputs} from '../release/inputs.mjs';
import {assign} from '../release/group.mjs';
import {assetName} from '../release/assets.mjs';
import {outputFiles} from '../rust/build.mjs';
import {goFile} from '../rust/group.mjs';
import {mingwRuntimeImports} from '../mingw.mjs';
import {mingwRuntimeImports as goSuites} from '../go/build.mjs';
import {suites} from '../lib.mjs';

const ordos = `[workspace]
members = ["."]

[package]
name = "ordos"
version = "0.1.0"

[package.metadata.pipeline-templates]
go = true
pdb = true
`;
const files = map => file => map[file] ?? null;

test("a Rust build runs Go when its Cargo.toml says so, with the Go its root go.mod names", () => {
  assert.equal(rustBuildsGo(ordos, files({'go.mod': 'module x\n\ngo 1.27.4\n'})), true);
  assert.equal(rustPublishesPdb(ordos), true);
  // logline has Go beside its Rust and builds them apart: nothing said, nothing installed.
  for (const text of [null, '[workspace]\nmembers = ["rust"]\n', '[package]\nname = "a"\n[package.metadata.pipeline-templates]\ngo = false\n']) {
    assert.equal(rustBuildsGo(text, files({'go.mod': 'module x\n'})), false);
    assert.equal(rustPublishesPdb(text), false);
  }
  // The workspace's table counts as a lone package's does.
  assert.equal(rustBuildsGo('[workspace]\n[workspace.metadata.pipeline-templates]\ngo = true\n', files({'go.mod': 'module x\n'})), true);
  assert.throws(() => rustBuildsGo(ordos, files({})), /no go\.mod at the root/);
  assert.throws(() => rustBuildsGo('[package]\nname = "a"\n[package.metadata.pipeline-templates]\ngo = "go.mod"\n', files({})), /go is true or false/);
  assert.throws(() => rustPublishesPdb('[package]\nname = "a"\n[package.metadata.pipeline-templates]\npdb = 1\n'), /pdb is true or false/);
});

test("the setting reaches the rust suite and the release only for a repository that has them", () => {
  const read = files({'Cargo.toml': ordos, 'go.mod': 'module x\n'});
  assert.equal(layout({suites: ['rust']}, 'romaine-life/ordos', {read}).rust.go, true);
  assert.equal(layout({suites: ['release'], release: {toolchains: ['rust']}}, 'romaine-life/ordos', {read}).rust.go, true);
  assert.equal(layout({suites: ['go']}, 'romaine-life/ordos', {read}).rust, undefined);
  assert.equal(layout({suites: ['rust']}, 'romaine-life/tuner', {read: files({'Cargo.toml': '[package]\nname = "tuner"\n'})}).rust, undefined);
});

test("ordos's release parts install Go, and no other Rust part's entry changes", () => {
  const windows = 'x86_64-pc-windows-msvc';
  const parts = cfg => releasePlan(cfg).matrix.include;
  const [part] = parts({rust: {go: true}, release: {toolchains: ['rust'], rustTargets: [{target: windows}]}});
  assert.deepEqual(part, {id: `rust-${windows}`, toolchain: 'rust', target: windows, installTarget: windows, features: '', noDefault: false, runner: 'windows-latest', go: true});
  const [plain] = parts({release: {toolchains: ['rust'], rustTargets: [{target: windows}]}});
  assert.equal('go' in plain, false);
  // Go's locks package it, as Cargo.lock does.
  const patterns = cfg => packagingInputs(cfg, () => null).patterns;
  for (const lock of ['**/go.mod', '**/go.sum']) {
    assert.ok(patterns({rust: {go: true}, release: {toolchains: ['rust']}}).includes(lock), lock);
    assert.ok(!patterns({release: {toolchains: ['rust']}}).includes(lock), lock);
  }
});

test("the release build and check-build jobs set up Go for a part that needs it", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'release/ci.yml'), 'utf8'));
  for (const job of ['build', 'check-build']) {
    const steps = workflow.jobs[job].steps, go = steps.find(step => step.uses === './_ci/actions/setup-go');
    assert.equal(go.if, "matrix.toolchain == 'go' || matrix.go", job);
    assert.ok(steps.indexOf(go) < steps.findIndex(step => step.run === 'node _ci/suites/release/build.mjs'), job);
  }
});

test("the rust suite's test jobs set up Go when the scope says the build runs it", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'rust/ci.yml'), 'utf8'));
  assert.equal(workflow.jobs.scope.outputs.go, '${{ steps.scope.outputs.go }}');
  for (const job of ['check-test-linux', 'check-test-windows', 'check-services']) {
    const steps = workflow.jobs[job].steps, go = steps.findIndex(step => step.uses === './_ci/actions/setup-go');
    assert.ok(go > 0, job);
    assert.equal(steps[go].if, "github.event.plan.outputs.go == 'true' || needs.scope.outputs.go == 'true'", job);
    assert.ok(go < steps.findIndex(step => step.run === 'node _ci/suites/rust/test.mjs'), job);
  }
  for (const job of ['check-format', 'check-typos', 'check-machete', 'check-audit']) {
    assert.ok(!workflow.jobs[job].steps.some(step => step.uses === './_ci/actions/setup-go'), `${job} builds nothing`);
  }
});

test("a group test sets up the Go a Go-building member names, after its clone and before its build", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'default/group.yml'), 'utf8'));
  for (const platform of ['linux', 'windows']) {
    const steps = workflow.jobs[`rust-${platform}`].steps;
    const prepare = steps.findIndex(step => step.run === `node _ci/suites/rust/group.mjs prepare ${platform}`);
    const go = steps.findIndex(step => step.uses === './_ci/actions/setup-go');
    const run = steps.findIndex(step => step.run === `node _ci/suites/rust/group.mjs test ${platform}`);
    assert.equal(steps[prepare].id, 'prepare');
    assert.ok(prepare < go && go < run, platform);
    assert.equal(steps[go].if, "steps.prepare.outputs.go != ''");
    assert.deepEqual(steps[go].with, {'go-version-file': '${{ steps.prepare.outputs.go }}'});
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-go-'));
  try {
    const at = (name, manifest, goMod) => {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'Cargo.toml'), manifest);
      if (goMod) fs.writeFileSync(path.join(dir, 'go.mod'), goMod);
      return {repo: `o/${name}`, root: '', dir};
    };
    const tuner = at('tuner', '[package]\nname = "tuner"\n'), world = at('ordos', ordos, 'module x\n\ngo 1.27.4\n');
    assert.equal(goFile([tuner]), '');
    assert.equal(goFile([tuner, world]), path.join(world.dir, 'go.mod'));
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test("the prebuild sets up Go on the runner where a Rust part builds Go", () => {
  const part = (id, toolchain, runner, extra = {}) => ({id, toolchain, runner, target: '', features: '', noDefault: false, ...extra});
  const {runners} = assign([
    {member: {repo: 'o/tuner'}, release: {parts: [part('rust-x86_64-pc-windows-msvc', 'rust', 'windows-latest')], fingerprint: 'ft', rust: 'stable'}},
    {member: {repo: 'o/ordos'}, release: {parts: [part('rust-x86_64-pc-windows-msvc', 'rust', 'windows-latest', {go: true})], fingerprint: 'fo', go: '1.27.4', rust: 'stable'}},
  ]);
  assert.deepEqual([runners.windows.go, runners.windows.rust], ['_prebuild/o/ordos/go.mod', '_prebuild/o/tuner']);
  assert.equal(runners.linux.go, '');
});

test("a Windows program publishes its PDB beside it when the release says so, under its platform's name", () => {
  const directory = path.join('target', 'x86_64-pc-windows-msvc', 'release');
  const windows = {windows: true, platformTarget: 'x86_64-pc-windows-msvc', directory};
  assert.deepEqual(outputFiles({name: 'ordos', kind: ['bin'], ...windows, pdb: true}), [
    {from: path.join(directory, 'ordos.exe'), to: 'ordos-x86_64-pc-windows-msvc.exe'},
    {from: path.join(directory, 'ordos.pdb'), to: 'ordos-x86_64-pc-windows-msvc.pdb'},
  ]);
  // A DLL's PDB is named after its file, as MSVC names it.
  assert.deepEqual(outputFiles({name: 'ordos-wer', kind: ['cdylib'], ...windows, pdb: true}).map(file => file.to), ['ordos_wer-x86_64-pc-windows-msvc.dll', 'ordos_wer-x86_64-pc-windows-msvc.pdb']);
  assert.deepEqual(outputFiles({name: 'ordos', kind: ['bin'], ...windows}).map(file => file.to), ['ordos-x86_64-pc-windows-msvc.exe']);
  assert.deepEqual(outputFiles({name: 'ordos', kind: ['bin'], windows: false, platformTarget: 'x86_64-unknown-linux-gnu', directory, pdb: true}).map(file => file.to), ['ordos-x86_64-unknown-linux-gnu']);
  const target = 'x86_64-pc-windows-msvc';
  assert.equal(assetName(`ordos-${target}.pdb`, {kind: 'rust', target}), 'ordos-windows-amd64.pdb');
  assert.equal(assetName(`ordos_wer-${target}.pdb`, {kind: 'rust', target}), 'ordos_wer-windows-amd64.pdb');
  assert.equal(assetName('ordos-x86_64-unknown-linux-gnu.pdb', {kind: 'rust', target: 'x86_64-unknown-linux-gnu'}), null);
});

test("the MinGW runtime check is one, for Go's DLLs and for a Rust file with Go linked in", () => {
  assert.equal(goSuites, mingwRuntimeImports);
  assert.deepEqual(mingwRuntimeImports('\tDLL Name: KERNEL32.dll\n\tDLL Name: libwinpthread-1.dll\n'), ['libwinpthread-1.dll']);
});

test("an in-world component releases as a library, which no PC installs", () => {
  const repo = 'romaine-life/tuner';
  const cfg = config(repo, ['ci-release', 'ci-rust', 'release-module', 'rust-test-windows'], {files: [], read: () => null});
  assert.equal(cfg.release.module, true);
  assert.deepEqual(releasePlan(cfg).matrix.include, []);
  assert.throws(() => validate({suites: ['release', 'rust'], topics: ['app', 'release-module']}, repo), /no PC installs: drop app/);
});

test("a Go component's change reaches ordos's Rust build: its go.work takes the group's Go modules it requires", async () => {
  const {planRust, prepare, selectPackages, goWorkFile} = await import('../rust/group.mjs');
  const {parseGroup} = await import('../go/group.mjs');
  const {execFileSync} = await import('node:child_process');
  const {pathToFileURL} = await import('node:url');
  const sha = n => String(n).repeat(40).slice(0, 40);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-go-group-'));
  try {
    const remote = (name, files) => {
      const dir = path.join(tmp, 'remote', name), git = (...args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8'}).trim();
      for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); }
      git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
      return git('rev-parse', 'HEAD');
    };
    const KB = 'forgejo.romaine.life/romaine-life/kb', PANE = 'forgejo.romaine.life/romaine-life/claude-pane', ORDOS = 'forgejo.romaine.life/romaine-life/ordos';
    const kb = remote('kb', {'go.mod': `module ${KB}\n\ngo 1.26.1\n`});
    const pane = remote('claude-pane', {'go.mod': `module ${PANE}\n\ngo 1.26.1\n\nrequire ${KB} v1.0.40\n`});
    const ordosHead = remote('ordos', {'Cargo.toml': ordos, 'Cargo.lock': 'version = 4\n', 'go.mod': `module ${ORDOS}\n\ngo 1.27.4\n\nrequire (\n\t${KB} v1.0.40\n\t${PANE} v0.2.0\n)\n`});
    // anvil's graph gives ordos's crate the Go requires of its go.mod (merge-queue cargo.go), so a
    // kb change has ordos as a Rust member as well as a Go one.
    const value = parseGroup(JSON.stringify({version: 3, repo: 'romaine-life/kb', sha: kb,
      libraries: [{repo: 'romaine-life/kb', sha: kb, module: KB, dir: '', kind: 'go'}],
      members: [
        {repo: 'romaine-life/claude-pane', sha: pane, topics: ['ci-go'], modules: [{path: PANE, dir: '', kind: 'go'}]},
        {repo: 'romaine-life/ordos', sha: ordosHead, topics: ['ci-go', 'ci-rust', 'rust-test-windows'], modules: [
          {path: `${ORDOS}#ordos`, dir: '', kind: 'cargo', root: ''}, {path: ORDOS, dir: '', kind: 'go'}]},
      ]}));
    const plan = planRust(value), fetched = [];
    assert.deepEqual(plan.windows.members, ['romaine-life/ordos']);
    const url = repo => { fetched.push(repo); return pathToFileURL(path.join(tmp, 'remote', repo.split('/')[1])).href; };
    const root = path.join(tmp, 'checkout'), clones = path.join(tmp, 'temp', 'rust-group');
    fs.mkdirSync(root, {recursive: true});
    fs.writeFileSync(path.join(root, 'go.mod'), `module ${KB}

go 1.26.1
`);
    const written = await prepare(value, plan, 'windows', {root, clones, url});
    assert.deepEqual(written.map(workspace => workspace.repo), ['romaine-life/ordos']);
    // The kb checkout is the job's own (the tested pull request's repository); claude-pane is cloned for ordos's Go.
    assert.deepEqual(fetched.sort(), ['romaine-life/claude-pane', 'romaine-life/ordos']);
    assert.equal(fs.readFileSync(written[0].patch, 'utf8'), '');
    const work = fs.readFileSync(goWorkFile(written[0], root), 'utf8'), slash = dir => dir.split(path.sep).join('/');
    assert.equal(work, `go 1.27.4\n\nuse (\n\t${slash(written[0].dir)}\n\t${slash(path.resolve(root))}\n\t${slash(path.join(clones, '_group', 'romaine-life', 'claude-pane'))}\n)\n`);
    // With Go from the group in it, every package of the workspace is tested.
    const metadata = {packages: [{id: 'ordos-id', name: 'ordos', source: null, manifest_path: path.join(written[0].dir, 'Cargo.toml')}], workspace_members: ['ordos-id'], resolve: {nodes: []}};
    assert.deepEqual(selectPackages(metadata, [], true), [{id: 'ordos-id', name: 'ordos'}]);
    assert.deepEqual(selectPackages(metadata, []), []);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test("a Go-building Rust build reaches our Go modules as the go suite does, after the git settings it was given", async () => {
  const {goBuildEnvironment} = await import('../rust/environment.mjs');
  const given = {GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.x.insteadOf', GIT_CONFIG_VALUE_0: 'y'};
  const env = goBuildEnvironment('module forgejo.romaine.life/romaine-life/ordos\n\nrequire forgejo.romaine.life/romaine-life/kb v1.0.40\n', 'tok', given);
  assert.equal(env.GOPRIVATE, 'forgejo.romaine.life/romaine-life/*,forgejo.romaine.life/ordos/*,forgejo.romaine.life/ix/*,github.com/romaine-life/*');
  assert.equal(env.GIT_CONFIG_COUNT, '5');
  assert.equal(env.GIT_CONFIG_KEY_1, 'url.https://forgejo.romaine.life/romaine-life/.insteadOf');
  assert.equal(env.GIT_CONFIG_KEY_2, 'http.https://forgejo.romaine.life/romaine-life/.extraheader');
  assert.equal(env.GIT_CONFIG_KEY_3, 'http.https://forgejo.romaine.life/ordos/.extraheader');
  assert.equal(env.GIT_CONFIG_KEY_4, 'http.https://forgejo.romaine.life/ix/.extraheader');
  assert.deepEqual(goBuildEnvironment('module x\n\nrequire golang.org/x/sys v0.1.0\n', 'tok', given), {});
});
