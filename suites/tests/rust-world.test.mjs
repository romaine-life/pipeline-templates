import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {parseGroup} from '../go/group.mjs';
import {planOutputs} from '../default/group.mjs';
import {changedFiles, dependents, isWorldBatch, narrowWorld, previousCommits, lockDependents, lockPackages, parseWorld, planWorld, prepareWorld, rootChanged, servicesOf, testAll, testFailures, testWorld, worldLockFile, worldOutputs} from '../rust/world.mjs';
import {test as groupTest} from '../rust/group.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const F = 'forgejo.romaine.life';
const rootToml = '[package]\nname = "ordos"\nversion = "0.1.0"\n\n[package.metadata.anvil]\nworld = true\n';
// ordos's lock: tuner takes music-core, which takes goos; kb takes goos only in its tests, which
// ordos's lock can't say (it records no dev-dependency of a package outside its workspace);
// the two serde entries are told apart by version.
const lock = (goosSha = sha(4)) => `version = 4

[[package]]
name = "ordos"
version = "0.1.0"
dependencies = [
 "kb",
 "logline",
 "tuner",
]

[[package]]
name = "tuner"
version = "0.1.5"
source = "git+https://${F}/ordos/tuner#${sha(1)}"
dependencies = [
 "music-core",
 "serde 1.0.0",
]

[[package]]
name = "music-core"
version = "0.2.0"
source = "git+https://${F}/ordos/Music-Core.git#${sha(2)}"
dependencies = [
 "goos",
]

[[package]]
name = "kb"
version = "0.1.0"
source = "git+https://${F}/ordos/kb#${sha(3)}"

[[package]]
name = "goos"
version = "0.1.0"
source = "git+https://${F}/ordos/goos#${goosSha}"
dependencies = [
 "serde 2.0.0 (registry+https://github.com/rust-lang/crates.io-index)",
 "logline 0.1.9 (git+https://${F}/ordos/logline)",
]

[[package]]
name = "logline"
version = "0.1.9"
source = "git+https://${F}/ordos/logline#${sha(5)}"

[[package]]
name = "serde"
version = "1.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "serde"
version = "2.0.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
`;
// anvil's world batch: goos changed, built in ordos's tree, ordos its one member.
const batch = (goosSha = sha(9)) => parseGroup(JSON.stringify({version: 3, repo: 'ordos/ordos', sha: sha(8),
  libraries: [{repo: 'ordos/goos', sha: goosSha, module: `${F}/ordos/goos#goos`, dir: '', kind: 'cargo'}],
  members: [{repo: 'ordos/ordos', sha: sha(8), topics: ['ci-rust', 'rust-test-windows'], modules: [{path: `${F}/ordos/ordos#ordos`, dir: '', kind: 'cargo', root: ''}]}]}));
const topics = {
  'ordos/goos': ['ci-rust', 'rust-test-linux', 'rust-test-windows'],
  'ordos/music-core': ['ci-rust', 'rust-test-windows'],
  'ordos/tuner': ['ci-rust', 'ci-cluster-service', 'service-greenmail', 'test-tool-bash'],
};

test('a world batch is the build of a root declaring its world, with the root its one member', () => {
  assert.equal(isWorldBatch(batch(), rootToml), true);
  assert.equal(isWorldBatch(batch(), '[package]\nname = "ordos"\n'), false);
  const library = parseGroup(JSON.stringify({...batch(), members: [...batch().members, {repo: 'ordos/tuner', sha: sha(1), topics: [], modules: [{path: `${F}/ordos/tuner#tuner`, dir: '', kind: 'cargo', root: ''}]}]}));
  assert.equal(isWorldBatch(library, rootToml), false);
});

test("the members depending on a changed one are read from the world's lock, each at the commit it takes", () => {
  const packages = lockPackages(lock());
  assert.deepEqual(packages.map(pkg => pkg.repo), [null, 'ordos/tuner', 'ordos/music-core', 'ordos/kb', 'ordos/goos', 'ordos/logline', null, null]);
  // tuner's `serde 1.0.0` and goos's `serde 2.0.0 (registry...)` are the two serde entries.
  assert.deepEqual(packages[1].deps, [2, 6]);
  // A git source is named without its commit.
  assert.deepEqual(packages[4].deps, [7, 5]);
  assert.deepEqual(dependents(packages, ['ordos/goos']), [{repo: 'ordos/music-core', sha: sha(2)}, {repo: 'ordos/tuner', sha: sha(1)}]);
  assert.deepEqual(dependents(packages, ['ordos/Music-Core']), [{repo: 'ordos/tuner', sha: sha(1)}]);
  assert.deepEqual(dependents(packages, ['ordos/tuner']), []);
  assert.deepEqual(dependents(packages, ['ordos/logline']).map(m => m.repo), ['ordos/goos', 'ordos/music-core', 'ordos/tuner']);
  assert.throws(() => lockPackages('[[package]'), /world's Cargo.lock isn't TOML/);
});

test("a member using a changed one only in its tests is found by its own lock, which records its dev-dependencies", async () => {
  // kb's own lock, at the commit the world takes it at, has goos (a dev-dependency of its tests).
  const kbLock = `version = 4

[[package]]
name = "kb"
version = "0.1.0"
dependencies = [
 "goos",
]

[[package]]
name = "goos"
version = "0.1.0"
source = "git+https://${F}/ordos/goos#${sha(6)}"
`;
  const read = [];
  const lockOf = async (repo, commit) => { read.push(`${repo}@${commit.slice(0, 1)}`); return repo === 'ordos/kb' ? kbLock : repo === 'ordos/logline' ? null : 'version = 4\n'; };
  const packages = lockPackages(lock());
  assert.deepEqual(dependents(packages, ['ordos/goos']).map(m => m.repo), ['ordos/music-core', 'ordos/tuner']);
  assert.deepEqual(await lockDependents(packages, ['ordos/goos'], lockOf), [{repo: 'ordos/kb', sha: sha(3)}]);
  // Every member but the changed one is read at the world's commit for it; one keeping no lock adds nothing.
  assert.deepEqual(read.sort(), ['ordos/kb@3', 'ordos/logline@5', 'ordos/music-core@2', 'ordos/tuner@1']);
  const world = await planWorld(batch(), lock(), async () => ['ci-rust', 'rust-test-windows'], undefined, lockOf);
  assert.deepEqual(world.members.map(m => m.repo), ['ordos/goos', 'ordos/kb', 'ordos/music-core', 'ordos/tuner']);
});

test('each member is tested where its topics say its rust suite tested it, and the plan turns those jobs on', async () => {
  const asked = [];
  const more = {...topics, 'ordos/kb': ['ci-rust', 'rust-test-linux', 'rust-test-windows']};
  const world = await planWorld(batch(), lock(), async repo => { asked.push(repo); return more[repo] ?? []; });
  // Every member of the world is placed: the ones the batch tests, and the rest, whose features its
  // build pins (PIPT-134); logline is out of the rust suite, so nothing pins it.
  assert.deepEqual(asked.sort(), ['ordos/goos', 'ordos/kb', 'ordos/logline', 'ordos/music-core', 'ordos/tuner']);
  assert.deepEqual(world.pinned, [{repo: 'ordos/kb', sha: sha(3), linux: true, windows: true}]);
  const where = Object.fromEntries(world.members.map(m => [m.repo, [m.changed && 'changed', m.skip || [m.linux && 'linux', m.windows && 'windows'].filter(Boolean).join('+'), m.tools.join(',')].filter(Boolean).join(' ')]));
  assert.deepEqual(where, {'ordos/goos': 'changed linux+windows', 'ordos/music-core': 'windows', 'ordos/tuner': 'linux bash'});
  assert.deepEqual(world.members.map(m => m.sha), [sha(9), sha(2), sha(1)]);
  assert.deepEqual(Object.keys(servicesOf(world)), ['greenmail']);
  // ordos tests on Windows alone; its members bring the Linux job and its services.
  const {outputs} = planOutputs(batch(), world);
  assert.equal(outputs['rust-windows'], true);
  assert.equal(outputs['rust-linux'], true);
  assert.equal(outputs['rust-services'], true);
  assert.deepEqual(parseWorld(outputs.world), world);
  // A member out of the rust suite is named and skipped.
  const skipped = await planWorld(batch(), lock(), async repo => repo === 'ordos/goos' ? ['ci-go'] : []);
  assert.equal(skipped.members[0].skip, 'not in the rust suite (no ci-rust topic)');
  assert.deepEqual(worldOutputs({'rust-linux': false, 'rust-windows': true, 'rust-services': false}, {members: []}), {'rust-linux': false, 'rust-windows': true, 'rust-services': false});
  assert.equal(planOutputs(batch()).outputs.world, '');
  assert.equal(parseWorld(''), null);
});

// Where the members can't be one workspace (PIPT-119), each member's own is tested, as before.
test("each member's workspace is tested with the world's lock and every changed member patched in, its own included", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-world-'));
  try {
    const remote = (name, files) => {
      const dir = path.join(tmp, 'remote', name), git = (...args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8'}).trim();
      for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); }
      git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
      return git('rev-parse', 'HEAD');
    };
    const goos = remote('goos', {'Cargo.toml': '[package]\nname = "goos"\n', 'Cargo.lock': 'version = 4\n'});
    const music = remote('music-core', {'Cargo.toml': '[package]\nname = "music-core"\n', 'Cargo.lock': `version = 4\n\n[[package]]\nname = "goos"\nversion = "0.1.0"\nsource = "git+https://${F}/ordos/goos.git#${sha(4)}"\n`});
    const root = path.join(tmp, 'checkout'), clones = path.join(tmp, 'temp', 'rust-group');
    fs.mkdirSync(root, {recursive: true});
    const worldLock = lock(goos).replace(sha(2), music);
    fs.writeFileSync(path.join(root, 'Cargo.lock'), worldLock);
    const group = batch(goos), world = await planWorld(group, worldLock, async repo => topics[repo] ?? []);
    const url = repo => pathToFileURL(path.join(tmp, 'remote', repo.split('/')[1])).href;
    // The changed member is the group's library, cloned by rust/group.mjs prepare: here by hand.
    const {cloneRepositories} = await import('../go/group.mjs');
    await cloneRepositories([{repo: 'ordos/goos', sha: goos}], {root: clones, url});
    await prepareWorld(group, world, 'windows', {root, clones, url});
    assert.equal(fs.readFileSync(worldLockFile(root), 'utf8'), worldLock);
    // The root's own fetch rewrites its lock; the world's is the one kept.
    fs.writeFileSync(path.join(root, 'Cargo.lock'), 'rewritten');
    const calls = [];
    const run = (args, {cwd}) => { calls.push([path.relative(clones, cwd), args.join(' ')]); return args[0] === 'test' && cwd.endsWith('music-core') ? 101 : 0; };
    // The world's lock takes our git crates, which cargo fetches signed in with the read token.
    const saved = {...process.env};
    process.env.PRIVATE_GIT_TOKEN = 'token';
    let outcome;
    try { outcome = await testWorld(group, world, 'windows', {root, clones, run, workspaceOf: () => { throw new Error('two packages named x'); }}); } finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); }
    const goosDir = path.join('_group', 'ordos', 'goos'), musicDir = path.join('_group', 'ordos', 'music-core');
    const patch = repo => path.resolve(root, '_group', `world-patch-ordos.${repo}.toml`);
    assert.deepEqual(calls, [
      [goosDir, `fetch --config ${patch('goos')}`], [goosDir, `test --locked --workspace --config ${patch('goos')}`],
      [musicDir, `fetch --config ${patch('music-core')}`], [musicDir, `test --locked --workspace --config ${patch('music-core')}`],
    ]);
    for (const dir of [goosDir, musicDir]) assert.equal(fs.readFileSync(path.join(clones, dir, 'Cargo.lock'), 'utf8'), worldLock);
    const goosPath = JSON.stringify(path.join(clones, goosDir).split(path.sep).join('/'));
    // goos patches itself (the world builds one copy); music-core's own lock spells goos with .git,
    // the world's without: Cargo's one source, so one table.
    for (const repo of ['goos', 'music-core']) assert.equal(fs.readFileSync(patch(repo), 'utf8'), `[patch."https://${F}/ordos/goos"]
goos = { path = ${goosPath} }
`, repo);
    assert.deepEqual(Object.fromEntries(Object.entries(outcome).map(([repo, {result, failed}]) => [repo, [result, ...failed]])), {'ordos/goos': ['pass'], 'ordos/music-core': ['fail', 'cargo test']});
    // Linux tests tuner alone, which isn't changed, so its clone is prepare's.
    assert.ok(!fs.existsSync(path.join(clones, '_group', 'ordos', 'tuner')));
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test("the group workflow's plan reads topics with a read token and hands the world to every Rust step", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'default/group.yml'), 'utf8'));
  const plan = workflow.jobs.plan;
  assert.equal(plan['enable-openid-connect'], true);
  const steps = plan.steps.map(step => step.id || step.run || step.uses);
  assert.ok(steps.indexOf('forgejo-read') < steps.indexOf('plan'));
  assert.equal(plan.steps.find(step => step.id === 'plan').env.READ_TOKEN, '${{ steps.forgejo-read.outputs.token }}');
  assert.equal(plan.outputs.world, '${{ steps.plan.outputs.world }}');
  for (const platform of ['linux', 'windows']) {
    const runs = workflow.jobs[`rust-${platform}`].steps.filter(step => /rust\/group\.mjs/.test(step.run || ''));
    assert.ok(runs.length >= 2);
    for (const step of runs) assert.equal(step.env.WORLD, '${{ needs.plan.outputs.world }}', step.run);
  }
});

// PIPT-119: the members are one workspace above their clones, fetched and built once, then each
// member's packages tested on that build, each with its own result.
test('the world members are tested as one workspace, built once, each keeping its own result', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-world-one-'));
  try {
    const root = path.join(tmp, 'checkout'), clones = path.join(tmp, 'temp', 'rust-group'), dir = path.join(clones, '_group');
    fs.mkdirSync(path.join(root, '_group'), {recursive: true});
    const worldLock = `version = 4\n\n[[package]]\nname = "goos"\nversion = "0.1.0"\nsource = "git+https://${F}/ordos/goos#${sha(4)}"\n`;
    fs.writeFileSync(worldLockFile(root), worldLock);
    for (const [repo, manifest] of [['goos', '[package]\nname = "goos"\n\n[workspace]\n'], ['music-core', '[workspace]\nmembers = ["core", "cli"]\n'], ['music-core/core', '[package]\nname = "music-core"\n'], ['music-core/cli', '[package]\nname = "music-cli"\n'], ['kb', '[package]\nname = "kb"\n'], ['broken', '[package]\n'], ['tuner', '[package]\nname = "tuner"\n']]) {
      fs.mkdirSync(path.join(dir, 'ordos', repo), {recursive: true});
      fs.writeFileSync(path.join(dir, 'ordos', repo, 'Cargo.toml'), manifest);
    }
    const at = (...parts) => path.join(dir, 'ordos', ...parts, 'Cargo.toml');
    const workspaces = {goos: {root: path.join(dir, 'ordos', 'goos'), packages: [{name: 'goos', manifest: at('goos')}]},
      'music-core': {root: path.join(dir, 'ordos', 'music-core'), packages: [{name: 'music-core', manifest: at('music-core', 'core')}, {name: 'music-cli', manifest: at('music-core', 'cli')}]},
      // kb isn't tested, and its package's name is its own; tuner's only package is named as goos's.
      kb: {root: path.join(dir, 'ordos', 'kb'), packages: [{name: 'kb', manifest: at('kb'), lib: false}]},
      tuner: {root: path.join(dir, 'ordos', 'tuner'), packages: [{name: 'goos', manifest: at('tuner')}]}};
    const group = {repo: 'ordos/ordos', sha: sha(1), libraries: [{repo: 'ordos/goos', sha: sha(4), module: `${F}/ordos/goos#goos`, dir: '.', kind: 'cargo'}], members: []};
    const world = {members: [{repo: 'ordos/goos', changed: true, windows: true, tools: []}, {repo: 'ordos/music-core', changed: false, windows: true, tools: []}],
      pinned: [{repo: 'ordos/kb', sha: sha(3), windows: true}, {repo: 'ordos/broken', sha: sha(6), windows: true}, {repo: 'ordos/tuner', sha: sha(1), windows: true}, {repo: 'ordos/logline', sha: sha(5), linux: true}]};
    const calls = [], seen = {};
    // cargo's stderr as a run with music-cli's integration test failing prints it.
    const run = (args, {cwd, stderr}) => {
      calls.push([path.relative(clones, cwd), args.join(' ')]);
      if (args[0] === 'fetch') { seen.manifest = fs.readFileSync(path.join(cwd, 'Cargo.toml'), 'utf8'); seen.goos = fs.readFileSync(at('goos'), 'utf8'); seen.virtual = fs.existsSync(path.join(dir, 'ordos', 'music-core', 'Cargo.toml')); seen.pin = fs.readFileSync(path.join(cwd, 'world-pin', 'Cargo.toml'), 'utf8'); return 0; }
      stderr('     Running tests\\play.rs\nerror: test failed, to rerun pass `-p music-cli --test play`\nerror: 1 target failed:\n    `-p music-cli --test play`\n');
      return 101;
    };
    const saved = {...process.env};
    process.env.PRIVATE_GIT_TOKEN = 'token';
    let outcome;
    try { outcome = await testWorld(group, world, 'windows', {root, clones, run, workspaceOf: cloned => { if (cloned.endsWith('broken')) throw new Error('cargo metadata failed'); return workspaces[path.basename(cloned)]; }}); }
    finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); }
    const patch = path.resolve(root, '_group', 'world-patch.toml');
    assert.deepEqual(calls, [
      ['_group', `fetch --config ${patch}`],
      ['_group', `test --locked --no-fail-fast --config ${patch} -p world-pin -p goos -p music-core -p music-cli`],
    ]);
    // Every member placed on Windows is in the workspace, tested or not; logline is placed on Linux alone.
    assert.match(seen.manifest, /members = \[\n  "ordos\/goos",\n  "ordos\/kb",\n  "ordos\/music-core\/cli",\n  "ordos\/music-core\/core",\n  "world-pin",\n  "world-pin\/stand-ins\/3",\n\]/);
    assert.match(seen.pin, /\[dependencies\.m0\]\npath = ".*ordos\/goos"\npackage = "goos"\n/);
    assert.match(seen.pin, /\[dependencies\.m3\]\npath = "stand-ins\/3"\npackage = "world-pin-3"\n/);
    assert.doesNotMatch(seen.pin, /tuner/, "a package named as a tested one's stays out");    assert.doesNotMatch(seen.goos, /\[workspace\]/, "a member's clone is no workspace of its own while the members' is");
    assert.equal(seen.virtual, false, "a virtual root's manifest is set aside");
    assert.match(fs.readFileSync(patch, 'utf8'), /^\[patch\."https:\/\/forgejo\.romaine\.life\/ordos\/goos"\]\ngoos = \{ path = /);
    assert.deepEqual(Object.fromEntries(Object.entries(outcome).map(([repo, {result, failed}]) => [repo, [result, ...failed]])), {'ordos/goos': ['pass'], 'ordos/music-core': ['fail', 'music-cli --test play']});
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

// PIPT-136: a changed member the platform doesn't place stays out of its pin, so Linux resolves the
// same features whichever Windows-only members a batch changes (run 430: music-core's rustfft took
// num-integer's std into Linux's build). One a member placed there uses (kb takes goos in its tests,
// by its own lock) is patched in outside the pin; one nothing placed there uses stays out entirely.
test("a changed member placed off the platform stays out of its pin, and of its workspace unless one there uses it", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-world-off-'));
  try {
    const root = path.join(tmp, 'checkout'), clones = path.join(tmp, 'temp', 'rust-group'), dir = path.join(clones, '_group');
    fs.mkdirSync(path.join(root, '_group'), {recursive: true});
    fs.writeFileSync(worldLockFile(root), lock());
    for (const [repo, manifest] of [['goos', '[package]\nname = "goos"\n'], ['music-core', '[package]\nname = "music-core"\n'], ['kb', '[package]\nname = "kb"\n'], ['logline', '[package]\nname = "logline"\n']]) {
      fs.mkdirSync(path.join(dir, 'ordos', repo), {recursive: true});
      fs.writeFileSync(path.join(dir, 'ordos', repo, 'Cargo.toml'), manifest);
    }
    fs.writeFileSync(path.join(dir, 'ordos', 'kb', 'Cargo.lock'), `version = 4\n\n[[package]]\nname = "kb"\nversion = "0.1.0"\ndependencies = [\n "goos",\n]\n\n[[package]]\nname = "goos"\nversion = "0.1.0"\nsource = "git+https://${F}/ordos/goos#${sha(4)}"\n`);
    const workspaces = Object.fromEntries(['goos', 'music-core', 'kb', 'logline'].map(name => [name, {root: path.join(dir, 'ordos', name), packages: [{name, manifest: path.join(dir, 'ordos', name, 'Cargo.toml')}]}]));
    const group = {repo: 'ordos/ordos', sha: sha(1), members: [], libraries: [
      {repo: 'ordos/goos', sha: sha(4), module: `${F}/ordos/goos#goos`, dir: '.', kind: 'cargo'},
      {repo: 'ordos/music-core', sha: sha(2), module: `${F}/ordos/music-core#music-core`, dir: '.', kind: 'cargo'}]};
    // goos and music-core changed, both placed on Windows alone; kb is tested on Linux, logline pinned there.
    const world = {members: [{repo: 'ordos/goos', changed: true, windows: true, tools: []}, {repo: 'ordos/music-core', changed: true, windows: true, tools: []},
      {repo: 'ordos/kb', changed: false, linux: true, services: {}, tools: []}], pinned: [{repo: 'ordos/logline', sha: sha(5), linux: true}]};
    const calls = [], seen = {};
    const run = (args, {cwd, env}) => {
      calls.push(args.join(' '));
      (seen.env ??= []).push(env);
      if (args[0] === 'fetch') { seen.manifest = fs.readFileSync(path.join(cwd, 'Cargo.toml'), 'utf8'); seen.pin = fs.readFileSync(path.join(cwd, 'world-pin', 'Cargo.toml'), 'utf8'); }
      return 0;
    };
    const saved = {...process.env};
    process.env.PRIVATE_GIT_TOKEN = 'token';
    let outcome;
    try { outcome = await testWorld(group, world, 'linux', {root, clones, run, workspaceOf: cloned => workspaces[path.basename(cloned)]}); }
    finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); }
    const patch = path.resolve(root, '_group', 'world-patch.toml');
    assert.deepEqual(calls, [`fetch --config ${patch}`, `test --locked --no-fail-fast --config ${patch} -p world-pin -p kb`]);
    assert.match(seen.manifest, /members = \[\n  "ordos\/goos",\n  "ordos\/kb",\n  "ordos\/logline",\n  "world-pin",\n\]/);
    assert.match(seen.pin, /package = "kb"/);
    assert.match(seen.pin, /package = "logline"/);
    assert.doesNotMatch(seen.pin, /goos|music-core/, 'the pin is the platform\'s members alone');
    const patched = fs.readFileSync(patch, 'utf8');
    assert.match(patched, /\[patch\."https:\/\/forgejo\.romaine\.life\/ordos\/goos"\]/, 'kb uses goos, so it is patched in');
    assert.doesNotMatch(patched, /music-core/i, 'nothing placed on Linux uses music-core');
    assert.deepEqual(Object.fromEntries(Object.entries(outcome).map(([repo, {result}]) => [repo, result])), {'ordos/kb': 'pass'});
    // Build scripts and proc-macros keep the debuginfo every crate has, whichever members are tested.
    for (const env of seen.env) assert.equal(env.CARGO_PROFILE_TEST_BUILD_OVERRIDE_DEBUG, 'true');
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

// What cargo prints on a --no-fail-fast run, read by package (cargo 1.100's wording).
test("a test run's failures are read by package: what didn't compile, and each failed target", () => {
  const {compiled, targets} = testFailures([
    'error: could not compile `bad` (lib) due to 1 previous error', 'warning: build failed, waiting for other jobs to finish...',
    'error: could not compile `bad` (lib test) due to 1 previous error',
    'error: test failed, to rerun pass `-p good --lib`', 'error: doctest failed, to rerun pass `-p good --doc`',
    'error: test failed, to rerun pass `-p good --test i`', 'error: 3 targets failed:', '    `-p good --lib`'].join('\n'));
  assert.deepEqual([...compiled], ['bad']);
  assert.deepEqual(Object.fromEntries([...targets].map(([pkg, set]) => [pkg, [...set]])), {good: ['--lib', '--doc', '--test i']});
});

// A member whose package doesn't compile fails, and the rest are tested again without it; a crate
// that isn't a member's fails them all.
test("a member that doesn't build fails, and the others are tested in a run without it", async () => {
  const members = [{repo: 'ordos/goos'}, {repo: 'ordos/music-core'}, {repo: 'ordos/kb'}];
  const packagesOf = new Map([['ordos/goos', ['goos']], ['ordos/music-core', ['music-core', 'music-cli']], ['ordos/kb', ['kb']]]);
  const calls = [];
  const run = (args, {stderr}) => {
    calls.push(args.filter((arg, i) => args[i - 1] === '-p').join(' '));
    if (calls.length === 1) { stderr('error: could not compile `music-cli` (bin "music") due to 2 previous errors\n'); return 101; }
    stderr('error: test failed, to rerun pass `-p kb --lib`\n');
    return 101;
  };
  const outcome = await testAll(members, packagesOf, {dir: '.', patch: 'p.toml', run, env: {}});
  assert.deepEqual(calls, ['goos music-core music-cli kb', 'goos kb']);
  assert.deepEqual(Object.fromEntries(Object.entries(outcome).map(([repo, {result, failed}]) => [repo, [result, ...failed]])),
    {'ordos/music-core': ['fail', 'music-cli (build)'], 'ordos/goos': ['pass'], 'ordos/kb': ['fail', 'kb --lib']});
  const stopped = await testAll(members, packagesOf, {dir: '.', patch: 'p.toml', env: {}, run: (args, {stderr}) => { stderr('error: could not compile `logline` (lib)\n'); return 101; }});
  assert.deepEqual(Object.values(stopped).map(({result, failed}) => [result, ...failed]), [['fail', 'cargo build: logline'], ['fail', 'cargo build: logline'], ['fail', 'cargo build: logline']]);
});

// PIPT-138: a fork's crate (globset 0.4.22+1) beside its crates.io namesake (0.4.22) is selected by
// name@version, as a bare name is ambiguous; cargo's rerun lines still give the result by name.
test('members are selected by name@version, and their results read back by name', async () => {
  const members = [{repo: 'ix/ripgrep'}, {repo: 'ix/lsd'}];
  const packagesOf = new Map([['ix/ripgrep', ['globset', 'ripgrep']], ['ix/lsd', ['lsd']]]);
  const specs = new Map([['ix/ripgrep', ['globset@0.4.22+1', 'ripgrep@16.0.0+1']], ['ix/lsd', ['lsd@1.2.0+1']]]);
  let called;
  const run = (args, {stderr}) => { called = args.filter((arg, i) => args[i - 1] === '-p'); stderr('error: test failed, to rerun pass `-p globset@0.4.22+1 --lib`\n'); return 101; };
  const outcome = await testAll(members, packagesOf, {dir: '.', patch: 'p.toml', run, env: {}, pin: true, specs});
  assert.deepEqual(called, ['world-pin', 'globset@0.4.22+1', 'ripgrep@16.0.0+1', 'lsd@1.2.0+1']);
  assert.deepEqual(Object.fromEntries(Object.entries(outcome).map(([repo, {result, failed}]) => [repo, [result, ...failed]])),
    {'ix/ripgrep': ['fail', 'globset --lib'], 'ix/lsd': ['pass']});
});

// PIPT-137: the test job builds the root only when the batch changes the root's own code.
test("a batch whose root commit moves only the lock and the root's version leaves the root's code alone", async () => {
  const entry = (file, id) => ({path: file, type: 'blob', sha: id});
  const main = [entry('Cargo.lock', 'l1'), entry('Cargo.toml', 't1'), entry('build.rs', 'b1'), {path: 'src', type: 'tree', sha: 's1'}];
  const treeOf = trees => async (repo, ref) => { if (!trees[ref]) throw new Error(`no tree ${ref}`); return trees[ref]; };
  const headOf = async () => sha(2);
  const quiet = console.log; console.log = () => {};
  try {
    // anvil's own root commit: a new lock and a new version line.
    assert.equal(await rootChanged('ix/ix', sha(1), {headOf, treeOf: treeOf({[sha(1)]: [entry('Cargo.lock', 'l2'), entry('Cargo.toml', 't2'), main[2], main[3]], [sha(2)]: main})}), false);
    // A root pull request in the batch: src changed, or a file added or removed.
    assert.equal(await rootChanged('ix/ix', sha(1), {headOf, treeOf: treeOf({[sha(1)]: [main[0], main[1], main[2], {...main[3], sha: 's2'}], [sha(2)]: main})}), true);
    assert.equal(await rootChanged('ix/ix', sha(1), {headOf, treeOf: treeOf({[sha(1)]: [...main, entry('README.md', 'r1')], [sha(2)]: main})}), true);
    assert.equal(await rootChanged('ix/ix', sha(1), {headOf, treeOf: treeOf({[sha(1)]: main.slice(0, 3), [sha(2)]: main})}), true);
    // The batch commit is the branch head: nothing changes.
    assert.equal(await rootChanged('ix/ix', sha(2), {headOf, treeOf: treeOf({})}), false);
    // What can't be read builds the root.
    assert.equal(await rootChanged('ix/ix', sha(1), {headOf, treeOf: treeOf({[sha(2)]: main})}), true);
    assert.equal(await rootChanged('ix/ix', sha(1), {headOf: async () => undefined, treeOf: treeOf({})}), true);
    assert.equal(await rootChanged('ix/ix', sha(1), {headOf: async () => { throw new Error('500'); }, treeOf: treeOf({})}), true);
  } finally { console.log = quiet; }
});

test("a world batch that leaves the root's code alone doesn't build the root in the test job", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'root-skip-'));
  try {
    const root = path.join(tmp, 'root');
    fs.mkdirSync(path.join(root, '_group'), {recursive: true});
    fs.writeFileSync(path.join(root, 'Cargo.toml'), rootToml);
    fs.writeFileSync(path.join(root, 'Cargo.lock'), 'version = 4\n');
    fs.writeFileSync(path.join(root, '_group', 'patch-ix.ix.toml'), '');
    const value = parseGroup(JSON.stringify({version: 3, repo: 'ix/ix', sha: sha(1),
      libraries: [{repo: 'ix/zoxide', sha: sha(2), module: `${F}/ix/zoxide#zoxide`, dir: '', kind: 'cargo'}],
      members: [{repo: 'ix/ix', sha: sha(1), topics: ['ci-rust', 'rust-test-windows'], modules: [{path: `${F}/ix/ix#ordos`, dir: '', kind: 'cargo', root: ''}]}]}));
    const {planRust} = await import('../rust/group.mjs');
    const plan = planRust(value);
    assert.equal(plan.windows.members.length, 1);
    const lines = [], quiet = console.log;
    console.log = line => lines.push(String(line));
    let outcome;
    try { outcome = await groupTest(value, plan, 'windows', {root, clones: path.join(tmp, 'clones'), world: {members: [], pinned: [], root: false}}); }
    finally { console.log = quiet; }
    // No cargo ran: a cargo fetch in this folder would have failed the root.
    assert.deepEqual(outcome['ix/ix'], {result: 'skip', failed: []});
    assert.ok(lines.some(line => /the batch changes only the root's Cargo\.lock and Cargo\.toml, so the root isn't built here/.test(line)), lines.join('\n'));
    assert.ok(!lines.some(line => line.startsWith('$ cargo')), lines.join('\n'));
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

// ORD-127: a changed member carries the commit main takes it at, and each member reading changed
// ones names them, so the test job tests only what the batch's compiled inputs reach.
test("the plan names, for each member reading changed ones, changed or not, the ones it reads", async () => {
  const lockOf = async repo => repo === 'ordos/kb' ? `version = 4

[[package]]
name = "goos"
version = "0.1.0"
source = "git+https://${F}/ordos/goos#${sha(6)}"
` : null;
  // goos and music-core change; main locks goos at sha(4) and music-core at sha(2).
  const group = parseGroup(JSON.stringify({...batch(), libraries: [...batch().libraries, {repo: 'ordos/music-core', sha: sha(7), module: `${F}/ordos/music-core#music-core`, dir: '', kind: 'cargo'}]}));
  const world = previousCommits(await planWorld(group, lock(), async () => ['ci-rust', 'rust-test-windows'], undefined, lockOf), lock());
  const by = Object.fromEntries(world.members.map(m => [m.repo, m]));
  assert.equal(by['ordos/goos'].from, sha(4));
  assert.equal(by['ordos/music-core'].from, sha(2));
  // music-core reads goos, and is changed itself: it is tested for goos's change too.
  assert.deepEqual(by['ordos/music-core'].via, ['ordos/goos']);
  assert.deepEqual(by['ordos/tuner'].via.sort(), ['ordos/goos', 'ordos/music-core']);
  assert.deepEqual(by['ordos/kb'].via, ['ordos/goos']);
  assert.equal(by['ordos/goos'].via, undefined);
});

test("a batch tests only the members its compiled inputs reach: a README tests nothing, a library change its readers, a test its member", async () => {
  const member = (repo, extra) => ({repo, sha: sha(9), linux: false, windows: true, services: {}, tools: [], ...extra});
  const world = {members: [member('ordos/goos', {changed: true, from: sha(4)}), member('ordos/music-core', {changed: false, via: ['ordos/goos']}),
    member('ordos/tuner', {changed: false, via: ['ordos/goos']})], pinned: [{repo: 'ordos/kb', sha: sha(3), windows: true, linux: false}]};
  const built = new Map([['ordos/goos', {built: true, lib: new Set(['src/lib.rs', 'README.md']), own: new Set(['tests/t.rs']), whole: new Set()}]]);
  const narrow = files => narrowWorld(world, 'windows', {profiles: [], read: () => built, changesOf: async () => files, log: () => {}});
  const tested = w => w.members.filter(m => m.windows).map(m => m.repo);

  const readme = await narrow(['docs/README.md', '.forgejo/workflows/ci.yml']);
  assert.deepEqual(tested(readme), []);
  // Left untested, each stays in the build's feature pin, still listed (a changed one is patched in).
  assert.deepEqual(readme.pinned.map(m => m.repo), ['ordos/kb', 'ordos/goos', 'ordos/music-core', 'ordos/tuner']);
  assert.equal(readme.members.length, 3);
  assert.deepEqual(tested(await narrow(['src/lib.rs'])), ['ordos/goos', 'ordos/music-core', 'ordos/tuner']);
  // An include_str!'d README is read by the library: its readers are tested.
  assert.deepEqual(tested(await narrow(['README.md'])), ['ordos/goos', 'ordos/music-core', 'ordos/tuner']);
  const own = await narrow(['tests/t.rs']);
  assert.deepEqual(tested(own), ['ordos/goos']);
  assert.deepEqual(own.pinned.map(m => m.repo), ['ordos/kb', 'ordos/music-core', 'ordos/tuner']);
  // Unknown reaches all: files that couldn't be read, a member new to the world, a plan from before.
  assert.equal(tested(await narrow(null)).length, 3);
  const created = {...world, members: [{...world.members[0], from: null}, ...world.members.slice(1)]};
  assert.equal(tested(await narrowWorld(created, 'windows', {profiles: [], read: () => built, changesOf: async () => [], log: () => {}})).length, 3);
  const old = {...world, members: world.members.map(({from, via, ...m}) => m)};
  assert.equal(await narrowWorld(old, 'windows', {profiles: [], read: () => { throw new Error('read'); }, changesOf: async () => [], log: () => {}}), old);
});

test("a changed member's files are read in its kept clone, fetching main's commit of it when the clone lacks it", async () => {
  const calls = [];
  const run = async args => {
    calls.push(args.slice(2).join(' '));
    if (args[2] === 'cat-file') throw new Error('missing');
    return args[2] === 'diff' ? 'README.md\0docs/a.md\0' : '';
  };
  assert.deepEqual(await changedFiles('/c/ordos/goos', {repo: 'ordos/goos', sha: sha(9), from: sha(4)}, {url: repo => `https://${F}/${repo}.git`, run}), ['README.md', 'docs/a.md']);
  assert.deepEqual(calls, [`cat-file -e ${sha(4)}^{commit}`, `fetch -q --depth 1 --no-tags https://${F}/ordos/goos.git ${sha(4)}`, `diff --name-only --no-renames -z ${sha(4)} ${sha(9)}`]);
  assert.equal(await changedFiles('/c', {repo: 'ordos/goos', sha: sha(9), from: sha(4)}, {url: () => '', run: async () => { throw new Error('gone'); }}), null);
});

test("WORLD_TEST_ALL tests every member placed on a platform for one batch, a deliberate fill, and nothing narrows it", async () => {
  const world = await planWorld(batch(), lock(), async repo => topics[repo] ?? ['ci-rust', 'rust-test-windows'], undefined, async () => null, {testAll: 'line-tables refill (PIPT-137)'});
  assert.deepEqual(world.members.map(m => m.repo).sort(), ['ordos/goos', 'ordos/kb', 'ordos/logline', 'ordos/music-core', 'ordos/tuner']);
  assert.deepEqual(world.pinned, []);
  assert.equal(world.testAll, 'line-tables refill (PIPT-137)');
  const narrowed = await narrowWorld({...world, members: world.members.map(m => m.changed ? {...m, from: sha(4)} : m)}, 'windows', {profiles: [], read: () => { throw new Error('read'); }, changesOf: async () => ['README.md'], log: () => {}});
  assert.deepEqual(narrowed.members.filter(m => m.windows).map(m => m.repo).sort(), world.members.filter(m => m.windows).map(m => m.repo).sort());
});
