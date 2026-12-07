import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {marker, parseGroup, planGroup, workspaceModules} from '../go/group.mjs';
import {cargoCanonical, defaultClones, lockSources, patchFile, patchIntoConfig, planRust, prepare, repoOf, results, rustNodes, selectPackages, workspaces} from '../rust/group.mjs';
import {planOutputs} from '../default/group.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const LOGLINE = 'forgejo.romaine.life/romaine-life/logline';
// logline today: a Go module at the root and a Rust crate in rust/, one tag versioning both.
const group = (change = {}) => ({
  version: 3, repo: 'romaine-life/logline', sha: sha(1),
  libraries: [
    {repo: 'romaine-life/logline', sha: sha(1), module: LOGLINE, dir: '', kind: 'go'},
    {repo: 'romaine-life/logline', sha: sha(1), module: `${LOGLINE}#logline`, dir: 'rust', kind: 'cargo'},
  ],
  members: [
    {repo: 'romaine-life/at-terminal', sha: sha(2), topics: ['ci-rust', 'rust-test-windows'], modules: [
      {path: 'forgejo.romaine.life/romaine-life/at-terminal#rioterm', dir: 'frontends/rioterm', kind: 'cargo', root: ''}]},
    {repo: 'romaine-life/tuimail', sha: sha(3), topics: ['ci-rust', 'ci-go'], modules: [
      {path: 'forgejo.romaine.life/romaine-life/tuimail#tuimail', dir: '', kind: 'cargo', root: ''},
      {path: 'forgejo.romaine.life/romaine-life/tuimail', dir: 'go', kind: 'go'}]},
    {repo: 'romaine-life/strip-owner', sha: sha(4), topics: ['ci-go'], modules: [{path: 'forgejo.romaine.life/romaine-life/strip-owner', dir: '', kind: 'go'}]},
    {repo: 'romaine-life/shows', sha: sha(5), topics: [], modules: [{path: 'forgejo.romaine.life/romaine-life/shows#shows', dir: 'app', kind: 'cargo', root: 'app'}]},
  ],
  ...change,
});
const parsed = value => parseGroup(JSON.stringify(value));

test('a version 3 group gives each entry its kind, and each Cargo member entry its workspace root', () => {
  assert.deepEqual(parsed(group()), group());
  const member = modules => ({members: [{repo: 'romaine-life/at-terminal', sha: sha(2), topics: [], modules}]});
  const bad = [
    [{libraries: [{repo: 'romaine-life/logline', sha: sha(1), module: LOGLINE, dir: ''}]}, /libraries\[0\] needs kind/],
    [{libraries: [{repo: 'romaine-life/logline', sha: sha(1), module: LOGLINE, dir: '', kind: 'npm'}]}, /kind "npm" isn't go or cargo/],
    // A Cargo node names its package after the repository.
    [{libraries: [{repo: 'romaine-life/logline', sha: sha(1), module: LOGLINE, dir: 'rust', kind: 'cargo'}]}, /isn't a Cargo node/],
    [member([{path: 'forgejo.romaine.life/romaine-life/at-terminal#rioterm', dir: 'x', kind: 'cargo'}]), /needs root/],
    [member([{path: 'forgejo.romaine.life/romaine-life/at-terminal', dir: '', kind: 'go', root: ''}]), /unknown field root/],
    [member([{path: 'forgejo.romaine.life/romaine-life/at-terminal#rioterm', dir: 'x', kind: 'cargo', root: 'y'}]), /root "y" doesn't hold dir "x"/],
    [member([{path: 'forgejo.romaine.life/romaine-life/at-terminal#a', dir: 'x', kind: 'cargo', root: ''}, {path: 'forgejo.romaine.life/romaine-life/at-terminal#b', dir: 'x', kind: 'cargo', root: ''}]), /folder "x" already holds/],
  ];
  for (const [change, error] of bad) assert.throws(() => parsed(group(change)), error, JSON.stringify(change));
  // A go.mod and a Cargo.toml share a folder.
  parsed(group(member([{path: 'forgejo.romaine.life/romaine-life/at-terminal#rioterm', dir: '', kind: 'cargo', root: ''}, {path: 'forgejo.romaine.life/romaine-life/at-terminal', dir: '', kind: 'go'}])));
});

test('each language plans its own members: Rust where its rust suite tests, Go where its go suite does', () => {
  const value = parsed(group()), rust = planRust(value), go = planGroup(value);
  const where = plan => Object.fromEntries(plan.members.map(member => [member.repo, member.skip || [member.linux && 'linux', member.windows && 'windows'].filter(Boolean).join(' ')]));
  assert.deepEqual(where(rust), {
    'romaine-life/at-terminal': 'windows', 'romaine-life/tuimail': 'linux',
    'romaine-life/strip-owner': 'no Cargo crate in the group', 'romaine-life/shows': 'not in the rust suite (no ci-rust topic)',
  });
  assert.deepEqual(where(go), {
    'romaine-life/at-terminal': 'no Go module in the group', 'romaine-life/tuimail': 'linux',
    'romaine-life/strip-owner': 'linux', 'romaine-life/shows': 'no Go module in the group',
  });
  // The Go workspace holds the Go entries alone.
  assert.deepEqual(workspaceModules(value, go, 'linux', 'r').map(module => module.path), [LOGLINE, 'forgejo.romaine.life/romaine-life/tuimail', 'forgejo.romaine.life/romaine-life/strip-owner']);
  assert.deepEqual(rust.members.find(member => member.repo === 'romaine-life/tuimail').modules.map(module => module.kind), ['cargo']);
  const {outputs} = planOutputs(value);
  assert.deepEqual(outputs, {sha: sha(1), 'go-linux': true, 'go-windows': false, 'rust-linux': true, 'rust-windows': true,
    'tofu-linux': false, 'tofu-windows': false, 'cargo-linux': false, 'cargo-windows': false, 'go-services': false, 'rust-services': false, tofu: outputs.tofu, world: ''});
  // A Rust-only change turns no Go job on.
  const cargoOnly = parsed(group({libraries: [group().libraries[1]], members: [group().members[0]]}));
  assert.deepEqual(Object.entries(planOutputs(cargoOnly).outputs).filter(([name]) => /^(go|rust)-(linux|windows)$/.test(name)),
    [['go-linux', false], ['rust-linux', false], ['go-windows', false], ['rust-windows', true]]);
});

test('a git URL names its repository however it is spelled', () => {
  for (const url of [`https://${LOGLINE}`, `https://${LOGLINE}.git`, `https://${LOGLINE}/`, 'https://Forgejo.Romaine.Life/Romaine-Life/logline.git/'.replace(/\/$/, ''),
    `ssh://git@${LOGLINE}.git`, `https://forgejo.romaine.life:443/romaine-life/logline`]) assert.equal(repoOf(url), LOGLINE, url);
  assert.equal(repoOf('not a url'), null);
  // Cargo takes these as one source; ssh and https stay two.
  assert.equal(cargoCanonical(`https://${LOGLINE}.git`), cargoCanonical(`https://${LOGLINE}/`));
  assert.notEqual(cargoCanonical(`ssh://git@${LOGLINE}`), cargoCanonical(`https://${LOGLINE}`));
  assert.equal(cargoCanonical('https://github.com/Nelsong6/Logline.git'), 'https://github.com/nelsong6/logline');
});

// A Cargo.lock as at-terminal's records logline: from git, at a tag, with its commit.
const lock = (url, more = '') => `# This file is automatically @generated by Cargo.
# It is not intended for manual editing.
version = 4

[[package]]
name = "anyhow"
version = "1.0.100"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "a23eb6b1614318a8071c9b2521f36b424b2c83db5eb3a0fead4a6c0809af6e61"

[[package]]
name = "at-protocol"
version = "0.1.3"
source = "git+https://forgejo.romaine.life/romaine-life/at-protocol?tag=v0.1.3#${sha(7)}"

[[package]]
name = "logline"
version = "0.1.9"
source = "git+${url}?tag=v0.1.9#${sha(8)}"
dependencies = [
 "anyhow",
]

[[package]]
name = "rioterm"
version = "0.2.0"
dependencies = [
 "at-protocol",
 "logline",
]
${more}`;

test("a lock's git sources keep the URL as the lock spells it", () => {
  assert.deepEqual(lockSources(lock(`https://${LOGLINE}.git`)), [
    {name: 'at-protocol', url: 'https://forgejo.romaine.life/romaine-life/at-protocol', repo: 'forgejo.romaine.life/romaine-life/at-protocol'},
    {name: 'logline', url: `https://${LOGLINE}.git`, repo: LOGLINE},
  ]);
  // A branch dependency's source has no query, only the commit.
  assert.deepEqual(lockSources(`version = 4\n[[package]]\nname = "x"\nversion = "0.1.0"\nsource = "git+https://h/o/x#${sha(9)}"\n`), [{name: 'x', url: 'https://h/o/x', repo: 'h/o/x'}]);
  assert.throws(() => lockSources('[[package]'), /Cargo.lock isn't TOML/);
});

test("the patch file puts every group node in place under the member's own spelling of its repository", () => {
  const root = path.resolve('/w');
  const nodes = [
    {key: `${LOGLINE}#logline`, repo: 'romaine-life/logline', dir: path.join(root, 'rust')},
    {key: `${LOGLINE}#logline-macros`, repo: 'romaine-life/logline', dir: path.join(root, 'rust', 'macros')},
    {key: 'forgejo.romaine.life/romaine-life/at-protocol#at-protocol', repo: 'romaine-life/at-protocol', dir: path.join(root, '_group', 'romaine-life', 'at-protocol', 'gen', 'rust')},
    // The member's own crate is its workspace's, never patched into it.
    {key: 'forgejo.romaine.life/romaine-life/at-terminal#rioterm', repo: 'romaine-life/at-terminal', dir: path.join(root, '_group', 'romaine-life', 'at-terminal', 'frontends', 'rioterm')},
  ];
  const slash = dir => dir.split(path.sep).join('/');
  for (const url of [`https://${LOGLINE}`, `https://${LOGLINE}.git`, `ssh://git@${LOGLINE}.git`, 'https://Forgejo.romaine.life/romaine-life/logline']) {
    const {text, nodes: patched} = patchFile(lock(url), nodes, 'romaine-life/at-terminal');
    assert.equal(text, [
      `[patch."https://forgejo.romaine.life/romaine-life/at-protocol"]`,
      `at-protocol = { path = ${JSON.stringify(slash(nodes[2].dir))} }`,
      '',
      `[patch.${JSON.stringify(url)}]`,
      `logline = { path = ${JSON.stringify(slash(nodes[0].dir))} }`,
      `logline-macros = { path = ${JSON.stringify(slash(nodes[1].dir))} }`,
      ''].join('\n'), url);
    assert.deepEqual(patched.map(node => node.key), nodes.slice(0, 3).map(node => node.key));
  }
  // Two spellings Cargo takes for one source are one table, under the lock's first; ssh and https are two.
  const two = patchFile(lock(`https://${LOGLINE}.git`, `\n[[package]]\nname = "logline"\nversion = "0.1.8"\nsource = "git+https://${LOGLINE}?rev=abc#${sha(6)}"\n`), nodes.slice(0, 1), 'romaine-life/at-terminal');
  assert.equal((two.text.match(/^\[patch\./gm) || []).length, 1);
  const both = patchFile(lock(`https://${LOGLINE}`, `\n[[package]]\nname = "logline"\nversion = "0.1.8"\nsource = "git+ssh://git@${LOGLINE}?rev=abc#${sha(6)}"\n`), nodes.slice(0, 1), 'romaine-life/at-terminal');
  assert.deepEqual(both.text.match(/^\[patch\.[^\]]+\]/gm), [`[patch."https://${LOGLINE}"]`, `[patch."ssh://git@${LOGLINE}"]`]);
  // A lock naming no group repository gets no file.
  assert.equal(patchFile(lock('https://forgejo.romaine.life/romaine-life/other'), nodes.slice(0, 2), 'romaine-life/at-terminal').text, '');
});

// cargo metadata's packages and resolve, cut to what the selection reads.
const metadata = root => {
  const pkg = (name, dir, source = null) => ({id: `${source ? `${source}#` : `path+file:///${dir}#`}${name}@0.1.0`, name, source, manifest_path: path.join(root, dir, 'Cargo.toml')});
  const packages = {
    logline: pkg('logline', 'logline/rust'), macros: pkg('logline-macros', 'logline/rust/macros'), anyhow: pkg('anyhow', 'x', 'registry+https://github.com/rust-lang/crates.io-index'),
    rioterm: pkg('rioterm', 'at/frontends/rioterm'), backend: pkg('rio-backend', 'at/rio-backend'), window: pkg('rio-window', 'at/rio-window'),
    tests: pkg('at-tests', 'at/tests'), cycle: pkg('cycle', 'at/cycle'),
  };
  const node = (from, ...to) => ({id: packages[from].id, deps: to.map(name => ({pkg: packages[name].id}))});
  return {packages: Object.values(packages), workspace_members: ['rioterm', 'backend', 'window', 'tests', 'cycle'].map(name => packages[name].id),
    resolve: {nodes: [node('logline', 'anyhow'), node('macros'), node('anyhow'), node('rioterm', 'backend', 'window'), node('backend', 'logline'), node('window', 'anyhow'),
      // A dev-dependency counts: its tests build against the change.
      node('tests', 'macros'), node('cycle', 'cycle', 'window')]}};
};

test('the tested packages are the workspace members whose dependencies of any kind reach a patched crate', () => {
  const root = path.resolve('/w');
  const value = metadata(root);
  assert.deepEqual(selectPackages(value, [path.join(root, 'logline', 'rust'), path.join(root, 'logline', 'rust', 'macros')]).map(pkg => pkg.name), ['at-tests', 'rio-backend', 'rioterm']);
  assert.deepEqual(selectPackages(value, [path.join(root, 'logline', 'rust')]).map(pkg => pkg.name), ['rio-backend', 'rioterm']);
  // The spec is cargo's package id, which -p takes whatever else shares the name.
  assert.equal(selectPackages(value, [path.join(root, 'logline', 'rust')])[0].id, value.packages.find(pkg => pkg.name === 'rio-backend').id);
  // A registry crate in the same folder name isn't the patch.
  assert.deepEqual(selectPackages(value, [path.join(root, 'x')]), []);
});

test('a member passes, fails with what failed, or skips when nothing it builds uses the change', () => {
  const plan = planRust(parsed(group()));
  const windows = results(plan, 'windows', new Map([['romaine-life/at-terminal', ['rioterm']]]), new Map([['romaine-life/at-terminal', ['rioterm (test)']]]));
  assert.deepEqual(windows['romaine-life/at-terminal'], {result: 'fail', failed: ['rioterm (test)']});
  assert.deepEqual(windows['romaine-life/tuimail'], {result: 'skip', failed: []});
  const linux = results(plan, 'linux', new Map([['romaine-life/tuimail', ['tuimail']]]), new Map());
  assert.deepEqual(linux['romaine-life/tuimail'], {result: 'pass', failed: []});
  // A workspace that wouldn't resolve with the change fails before any package is chosen.
  assert.deepEqual(results(plan, 'linux', new Map(), new Map([['romaine-life/tuimail', ['.: cargo fetch']]]))['romaine-life/tuimail'], {result: 'fail', failed: ['.: cargo fetch']});
  assert.ok(marker);
});

test("the clones go in the job's temporary folder, which is outside its checkout", () => {
  assert.equal(defaultClones({RUNNER_TEMP: path.resolve('/runner/_temp')}), path.join(path.resolve('/runner/_temp'), 'rust-group'));
  assert.equal(defaultClones({}), path.join(os.tmpdir(), 'rust-group'));
});

test('prepare fetches each Rust member outside the checkout and writes its patch file from its own lock', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-group-'));
  try {
    const remote = (name, files) => {
      const dir = path.join(tmp, 'remote', name), git = (...args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8'}).trim();
      for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); }
      git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
      return git('rev-parse', 'HEAD');
    };
    const terminal = remote('at-terminal', {'Cargo.lock': lock(`https://${LOGLINE}`), 'frontends/rioterm/Cargo.toml': ''});
    const tuimail = remote('tuimail', {'Cargo.lock': lock(`https://${LOGLINE}.git`), 'Cargo.toml': ''});
    const root = path.join(tmp, 'checkout');
    fs.mkdirSync(path.join(root, 'rust'), {recursive: true});
    const value = parsed(group({members: [{...group().members[0], sha: terminal, topics: ['ci-rust']}, {...group().members[1], sha: tuimail}]}));
    const plan = planRust(value), fetched = [];
    const url = repo => { fetched.push(repo); return pathToFileURL(path.join(tmp, 'remote', repo.split('/')[1])).href; };
    // The clones sit outside the checkout, whose root may be a Cargo workspace that would claim them.
    const clones = path.join(tmp, 'temp', 'rust-group');
    const written = await prepare(value, plan, 'linux', {root, clones, url});
    assert.deepEqual(written.map(workspace => path.relative(clones, workspace.dir)), [path.join('_group', 'romaine-life', 'at-terminal'), path.join('_group', 'romaine-life', 'tuimail')]);
    assert.deepEqual(fetched.sort(), ['romaine-life/at-terminal', 'romaine-life/tuimail']);
    assert.deepEqual(written.map(workspace => path.basename(workspace.patch)), ['patch-romaine-life.at-terminal.toml', 'patch-romaine-life.tuimail.toml']);
    const logline = path.resolve(root, 'rust').split(path.sep).join('/');
    assert.equal(fs.readFileSync(written[1].patch, 'utf8'), `[patch."https://${LOGLINE}.git"]\nlogline = { path = ${JSON.stringify(logline)} }\n`);
    // Each member's nodes reach the others: tuimail's lock names no at-terminal, so only logline.
    assert.deepEqual(rustNodes(value, plan, 'linux', root, clones).map(node => node.key), [`${LOGLINE}#logline`, 'forgejo.romaine.life/romaine-life/at-terminal#rioterm', 'forgejo.romaine.life/romaine-life/tuimail#tuimail']);
    assert.deepEqual(workspaces(value, plan, 'windows', root, clones), []);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

// anvil dispatches default/group.yml; its result is the run's state, so every test job counts.
test('the group workflow plans once, then runs each language on each platform where it has members', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'default/group.yml'), 'utf8'));
  const old = YAML.parse(fs.readFileSync(path.join(suites, 'go/group.yml'), 'utf8'));
  const rustCi = YAML.parse(fs.readFileSync(path.join(suites, 'rust/ci.yml'), 'utf8'));
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['pr', 'group']);
  assert.deepEqual(workflow.concurrency, {group: 'suite-group-${{ github.repository }}-${{ inputs.pr }}', 'cancel-in-progress': true});
  assert.deepEqual(Object.keys(workflow.jobs), ['plan', 'go-linux', 'go-windows', 'rust-linux', 'rust-windows', 'release', 'image']);
  assert.equal(workflow.jobs.plan.steps.find(step => step.id === 'plan').run, 'node _ci/suites/default/group.mjs plan');
  for (const platform of ['linux', 'windows']) {
    // The Go jobs are go/group.yml's, renamed.
    const go = workflow.jobs[`go-${platform}`], before = old.jobs[`test-${platform}`];
    // Less the steps only a world batch has: stopping it once it has failed (PIPT-124), and laying
    // its launcher in (PIPT-125), which a Go group test alone doesn't.
    const stopping = step => step.id === 'forgejo-stop' || step.run === 'node _ci/suites/stop-run.mjs' || step.uses === './_ci/actions/world-launcher';
    assert.deepEqual(go.steps.filter(step => !stopping(step)).map(step => step.run || step.uses), before.steps.map(step => step.run || step.uses));
    assert.equal(go.if, `needs.plan.outputs.go-${platform} == 'true'`);
    const rust = workflow.jobs[`rust-${platform}`], own = rustCi.jobs[`check-test-${platform}`];
    // A world batch's Windows job runs on the world's runner, any other group test's where its own tests would (PIPT-123).
    assert.equal(rust['runs-on'], platform === 'windows' ? "${{ needs.plan.outputs.world != '' && 'world-build' || 'windows-latest' }}" : own['runs-on']);
    assert.deepEqual(rust.defaults, own.defaults);
    assert.equal(rust.needs, 'plan');
    assert.equal(rust.if, `needs.plan.outputs.rust-${platform} == 'true'`);
    for (const language of ['go', 'rust']) assert.equal(workflow.jobs.plan.outputs[`${language}-${platform}`], `\${{ steps.plan.outputs.${language}-${platform} }}`);
    const runs = rust.steps.map(step => step.run || step.uses);
    assert.equal(rust.steps[0].with.ref, '${{ needs.plan.outputs.sha }}');
    for (const uses of ['./_ci/actions/suite', './_ci/actions/home-cache', './_ci/actions/rust-toolchain']) assert.ok(runs.includes(uses), uses);
    assert.deepEqual(rust.steps.find(step => step.uses === './_ci/actions/rust-toolchain').with, {toolchain: 'project', components: 'clippy'});
    assert.ok(runs.indexOf(`node _ci/suites/rust/group.mjs prepare ${platform}`) < runs.indexOf(`node _ci/suites/rust/group.mjs test ${platform}`));
    const testStep = rust.steps.find(step => step.run === `node _ci/suites/rust/group.mjs test ${platform}`);
    assert.deepEqual(Object.keys(testStep.env), ['GROUP', 'WORLD', 'PRIVATE_GIT_TOKEN']);
  }
  const linux = workflow.jobs['rust-linux'].steps;
  assert.equal(linux.find(step => step.run === 'node _ci/suites/rust/group.mjs services').if, "needs.plan.outputs.rust-services == 'true'");
  // Its services are removed whatever happened, before a failed world batch stops (PIPT-124).
  assert.deepEqual(linux.at(-3), {name: 'Remove job services', if: 'always()', run: 'node _ci/suites/services.mjs stop'});
});

// A member that dev-depends on a test kit depending back on it is a cycle: the kit reaches the
// library through the member, and is tested with it (join-ci-review, PIPT-97).
test('a package reaching the change through a cycle is selected', () => {
  const root = path.resolve('ws'), lib = path.join(root, 'lib');
  const pkg = (id, dir) => ({id, name: id, source: null, manifest_path: path.join(dir, 'Cargo.toml')});
  const node = (id, ...deps) => ({id, deps: deps.map(dep => ({pkg: dep}))});
  const metadata = {
    packages: [pkg('lib', lib), pkg('foo', path.join(root, 'foo')), pkg('foo-testkit', path.join(root, 'foo-testkit')), pkg('other', path.join(root, 'other'))],
    workspace_members: ['foo', 'foo-testkit', 'other'],
    // foo's test kit comes first in its deps, so a walk from foo meets the cycle before lib.
    resolve: {nodes: [node('foo', 'foo-testkit', 'lib'), node('foo-testkit', 'foo'), node('lib'), node('other')]},
  };
  assert.deepEqual(selectPackages(metadata, [lib]).map(p => p.name), ['foo', 'foo-testkit']);
});

test("a workspace's own .cargo/config.toml carries the group's patch, for a cargo its build starts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-config-'));
  const patch = '[patch."https://forgejo.romaine.life/ordos/language"]\nat-language = { path = "/clones/language" }\n';
  const logs = [];
  assert.equal(patchIntoConfig(dir, patch, line => logs.push(line)), true);
  assert.ok(fs.readFileSync(path.join(dir, '.cargo', 'config.toml'), 'utf8').includes(patch));
  // A config the workspace keeps (ordos's rustflags) stays, with the patch after it.
  const kept = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-config-'));
  fs.mkdirSync(path.join(kept, '.cargo'));
  const own = '[target.x86_64-pc-windows-msvc]\nrustflags = ["-C", "target-feature=+crt-static"]';
  fs.writeFileSync(path.join(kept, '.cargo', 'config.toml'), own);
  assert.equal(patchIntoConfig(kept, patch), true);
  const text = fs.readFileSync(path.join(kept, '.cargo', 'config.toml'), 'utf8');
  assert.ok(text.startsWith(own + '\n'));
  assert.ok(text.endsWith(patch));
  // One that patches already is left as it is: a second table of a URL is a TOML error.
  assert.equal(patchIntoConfig(kept, patch, line => logs.push(line)), false);
  assert.equal(fs.readFileSync(path.join(kept, '.cargo', 'config.toml'), 'utf8'), text);
  assert.match(logs.at(-1), /patches already/);
  // An empty patch file (a workspace the test builds with nothing in place) writes nothing.
  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-config-'));
  assert.equal(patchIntoConfig(none, ''), false);
  assert.equal(fs.existsSync(path.join(none, '.cargo')), false);
});
