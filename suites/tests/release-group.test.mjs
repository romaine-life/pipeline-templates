import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {hash} from '../lib.mjs';
import {config} from '../config.mjs';
import {releasePlan} from '../release/plan.mjs';
import {buildFingerprint, buildInputs, differing, inputDigests} from '../release/prior-build.mjs';
import {anvil, assign, attestation, oneLine, buildAll, buildEnvironment, cargoRoutes, fetchPlan, goProxy, lockSources, memberRelease, parseInput, parsePlan, planRepo, planRepoDir, planRepos, readReleases, readToken, recreate, recreateAll, sourceRepo, spawnWith, takenCrates} from '../release/group.mjs';
import {addGitConfig} from '../rust/environment.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const temp = name => fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
const git = (dir, args, env = {}) => { const r = spawnSync('git', args, {cwd: dir, encoding: 'utf8', env: {...process.env, ...env}}); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const files = (dir, entries) => { for (const [file, text] of Object.entries(entries)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); } };

// anvil's clone of a member: its main, and the bump commit a landing's plan holds, made with
// git's porcelain (git commit) as anvil makes it, with a fixed author, committer and dates.
function anvilClone() {
  const dir = temp('anvil-clone');
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  files(dir, {'go.mod': 'module example.com/app\n\ngo 1.26.1\n\nrequire example.com/lib v0.4.0\n', 'go.sum': 'example.com/lib v0.4.0 h1:old=\n', 'main.go': 'package main\n\nfunc main() {}\n', 'old.txt': 'gone\n'});
  git(dir, ['add', '.']);
  git(dir, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base']);
  const parent = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '-q', '-b', 'plan']);
  const bump = {'go.mod': 'module example.com/app\n\ngo 1.26.1\n\nrequire example.com/lib v0.4.1\n', 'go.sum': 'example.com/lib v0.4.1 h1:new=\nexample.com/lib v0.4.1/go.mod h1:mod=\n', 'tools/run.sh': '#!/bin/sh\necho run\n'};
  files(dir, bump);
  git(dir, ['rm', '-q', 'old.txt']);
  git(dir, ['add', '.']);
  git(dir, ['update-index', '--chmod=+x', 'tools/run.sh']);
  const message = 'Take example.com/lib v0.4.1 — the landing of o/lib#12\n\nAnvil-Prebuilt: o/lib@' + sha(2) + '\n';
  const author = {name: 'merge-queue', email: 'merge-queue@noreply.forgejo.romaine.life', date: '1764590400 -0800'}, committer = {...author, date: '1764590461 +0000'};
  git(dir, ['-c', 'commit.gpgSign=false', 'commit', '-q', '--cleanup=verbatim', '-m', message], {
    GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: author.date, GIT_COMMITTER_NAME: committer.name, GIT_COMMITTER_EMAIL: committer.email, GIT_COMMITTER_DATE: committer.date});
  const commit = git(dir, ['rev-parse', 'HEAD']);
  const body = git(dir, ['cat-file', 'commit', commit]);
  const stored = body.slice(body.indexOf('\n\n') + 2);
  const member = {repo: 'o/app', prebuild: true, topics: ['ci-go', 'ci-release', 'release-go', 'app'], tag: 'v0.3.7', parent, commit,
    message: `${stored}\n`, author, committer,
    files: [...['go.mod', 'go.sum'].map(file => ({path: file, mode: '100644', content: Buffer.from(bump[file]).toString('base64')})),
      {path: 'tools/run.sh', mode: '100755', content: Buffer.from(bump['tools/run.sh']).toString('base64')}, {path: 'old.txt', deleted: true}]};
  return {dir, member, url: pathToFileURL(dir).href, remove: () => fs.rmSync(dir, {recursive: true, force: true})};
}

test("a planned commit is made again byte for byte from the plan, and checked out", async () => {
  const clone = anvilClone(), dir = temp('recreated');
  try {
    const made = await recreate(clone.member, path.join(dir, 'app'), {url: clone.url, log: () => {}});
    assert.equal(made, clone.member.commit);
    assert.equal(git(path.join(dir, 'app'), ['rev-parse', 'HEAD']), clone.member.commit);
    assert.equal(git(path.join(dir, 'app'), ['show', 'HEAD:go.mod']), 'module example.com/app\n\ngo 1.26.1\n\nrequire example.com/lib v0.4.1');
    assert.ok(fs.existsSync(path.join(dir, 'app', 'main.go')));
    assert.equal(fs.existsSync(path.join(dir, 'app', 'old.txt')), false);
    assert.equal(git(path.join(dir, 'app'), ['ls-files', '-s', 'tools/run.sh']).split(' ')[0], '100755');
    // The build's dist/ isn't the commit's: Go must not stamp the release dirty.
    fs.mkdirSync(path.join(dir, 'app', 'dist'));
    fs.writeFileSync(path.join(dir, 'app', 'dist', 'app.exe'), 'x');
    assert.equal(git(path.join(dir, 'app'), ['status', '--porcelain']), '');
    // Any difference from what anvil holds is a different commit, refused naming the repository.
    for (const change of [{author: {...clone.member.author, date: '1764590401 -0800'}}, {message: clone.member.message.trimEnd()},
      {files: clone.member.files.slice(1)}, {files: clone.member.files.map(file => file.path === 'tools/run.sh' ? {...file, mode: '100644'} : file)}]) {
      await assert.rejects(recreate({...clone.member, ...change}, path.join(dir, 'again'), {url: clone.url, log: () => {}}), /o\/app: the planned commit made again is [0-9a-f]{40}, not/);
    }
    // Several at once, each in _prebuild/<owner>/<name>.
    await recreateAll([clone.member, {...clone.member, repo: 'o/twin'}], {root: dir, url: () => clone.url});
    assert.equal(git(path.join(dir, '_prebuild', 'o', 'twin'), ['rev-parse', 'HEAD']), clone.member.commit);
  } finally { clone.remove(); fs.rmSync(dir, {recursive: true, force: true}); }
});

// A plan anvil made for a crate with Rust users (merge-queue's newCargoPrepFix, written by its own
// planner at d4e9788): romaine-life/example holds the crate, rmid a crate taking it by tag and rapp
// an app taking both. Its origin is made again here as that test makes it (the same files, people
// and dates), so the commits it names are these.
const cargoFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/anvil-cargo-plan.json', import.meta.url), 'utf8'));
const crateManifest = '[package]\nname = "example"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n';
function exampleOrigin() {
  const root = temp('anvil-origin'), bare = path.join(root, 'romaine-life', 'example.git'), work = path.join(root, 'work');
  const env = {GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    GIT_AUTHOR_DATE: '1764547200 +0000', GIT_COMMITTER_DATE: '1764547200 +0000'};
  fs.mkdirSync(bare, {recursive: true});
  git(bare, ['init', '--bare', '-q', '-b', 'main'], env);
  git(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true'], env);
  git(root, ['init', '-q', '-b', 'main', work], env);
  files(work, {'Cargo.toml': crateManifest, 'src/lib.rs': 'pub fn v() -> i32 { 1 }\n'});
  git(work, ['add', '-A'], env);
  git(work, ['commit', '-q', '-m', 'change'], env);
  const main = git(work, ['rev-parse', 'HEAD']);
  git(bare, ['fetch', '-q', work, 'main:main'], env);
  git(bare, ['tag', 'v0.1.0', main], env);
  git(work, ['checkout', '-q', '-b', 'branch-1'], env);
  files(work, {'src/lib.rs': 'pub fn v() -> i32 { 2 }\n'});
  git(work, ['commit', '-q', '-am', 'pr'], env);
  const head = git(work, ['rev-parse', 'HEAD']);
  git(bare, ['fetch', '-q', work, 'branch-1:refs/pull/1/head'], env);
  return {root, bare, main, head, url: pathToFileURL(bare).href, remove: () => fs.rmSync(root, {recursive: true, force: true})};
}

test("the library's landing commit anvil planned is made again here, and held whole at its predicted tag", async () => {
  const origin = exampleOrigin(), dir = temp('plan-repos');
  try {
    const bytes = Buffer.from(cargoFixture.plan), plan = parsePlan(bytes, parseInput(cargoFixture.input), {repository: 'romaine-life/example', sha: cargoFixture.head});
    const library = plan.library;
    // The origin is the one anvil planned on.
    assert.equal(origin.main, library.parent);
    assert.equal(origin.head, cargoFixture.head);
    const repo = path.join(dir, 'example.git');
    assert.equal(await planRepo(library, repo, {url: origin.url, head: plan.head, log: () => {}}), library.commit);
    assert.equal(git(repo, ['rev-parse', `${library.tag}^{commit}`]), library.commit);
    assert.equal(git(repo, ['rev-parse', 'v0.1.0^{commit}']), library.parent, 'Forgejo\'s own tags are there too');
    assert.equal(git(repo, ['rev-parse', 'HEAD']), library.commit, 'HEAD names its default branch, at the commit, as Forgejo\'s will once it lands');
    assert.equal(git(repo, ['rev-parse', '--is-shallow-repository']), 'false', 'cargo takes no ref from a shallow repository');
    assert.equal(git(repo, ['cat-file', '-p', library.commit]).split('\n').find(line => line.startsWith('tree ')), `tree ${library.tree}`);
    // The plan job's check needs only the two commits.
    assert.equal(await planRepo(library, path.join(dir, 'check.git'), {url: origin.url, head: plan.head, shallow: true, log: () => {}}), library.commit);
    // Anything else is another commit, refused naming the library.
    await assert.rejects(planRepo({...library, message: 'Faster v (#2)\n'}, repo, {url: origin.url, head: plan.head, log: () => {}}), /romaine-life\/example: the landing commit made again is [0-9a-f]{40}, not c1e996f/);
    await assert.rejects(planRepo(library, repo, {url: origin.url, head: library.parent, log: () => {}}), /the plan isn't of this head/);
    // A tag Forgejo already has means the plan is out of date.
    git(origin.bare, ['tag', library.tag, library.parent]);
    await assert.rejects(planRepo(library, repo, {url: origin.url, head: plan.head, log: () => {}}), /can't hold c1e996f[0-9a-f]* at v0\.1\.1, its predicted tag/);
    // A plan's library is checked whole.
    const refused = (over, why) => { const text = Buffer.from(JSON.stringify({...JSON.parse(cargoFixture.plan), library: {...library, ...over}})); assert.throws(() => parsePlan(text, {id: plan.id, digest: hash(text)}), why); };
    refused({repo: 'romaine-life/other'}, /isn't the plan's library/);
    refused({tree: 'abc'}, /tree "abc" isn't a full object id/);
    refused({tag: 'v 1'}, /isn't a release tag/);
    refused({author: {...library.author, date: 'now'}}, /library author: date/);
    refused({extra: 1}, /library: unknown field extra/);
  } finally { origin.remove(); fs.rmSync(dir, {recursive: true, force: true}); }
});

test("each building member's planned lock names the crates held for it, and a member's bump is held at its tag too", async () => {
  const bytes = Buffer.from(cargoFixture.plan), plan = parsePlan(bytes, parseInput(cargoFixture.input));
  const member = repo => plan.members.find(entry => entry.repo === repo);
  // rapp takes the landing commit and rmid's planned bump; rmid the landing commit alone.
  assert.deepEqual(takenCrates(plan, [member('romaine-life/rapp')]).map(entry => entry.repo), ['romaine-life/example', 'romaine-life/rmid']);
  assert.deepEqual(takenCrates(plan, [member('romaine-life/rmid')]).map(entry => entry.repo), ['romaine-life/example']);
  assert.deepEqual(takenCrates({...plan, library: undefined}, [member('romaine-life/rmid')]), []);
  assert.equal(planRepoDir('w', 'o/a'), path.join('w', '_prebuild', '.plans', 'o', 'a') + '.git');
  // A member's bump: its planned files over its parent, in a bare repository of the run's own.
  const clone = anvilClone(), dir = temp('member-repo');
  try {
    const repo = path.join(dir, 'app.git');
    assert.equal(await planRepo(clone.member, repo, {url: clone.url, log: () => {}}), clone.member.commit);
    assert.equal(git(repo, ['rev-parse', `${clone.member.tag}^{commit}`]), clone.member.commit);
    assert.equal(fs.existsSync(`${repo}.index`) || fs.existsSync(`${repo}.work`), false);
    await planRepos([clone.member], {root: dir, url: () => clone.url, log: () => {}});
    assert.equal(git(planRepoDir(dir, 'o/app'), ['rev-parse', clone.member.tag]), clone.member.commit);
    await assert.rejects(planRepos([{...clone.member, files: clone.member.files.slice(1)}], {root: dir, url: () => clone.url, log: () => {}}), /couldn't hold every planned crate at its tag:\no\/app: the planned commit made again/);
  } finally { clone.remove(); fs.rmSync(dir, {recursive: true, force: true}); }
});

test("cargo reaches each held crate by the URL its lock writes, and every other git source still reaches Forgejo", () => {
  const lock = [
    'source = "git+https://forgejo.romaine.life/romaine-life/fzt?tag=v0.2.125#' + sha(1) + '"',
    'source = "git+https://forgejo.romaine.life/romaine-life/fzt-picker?tag=v0.1.3#' + sha(2) + '"',
    'source = "git+https://github.com/Romaine-Life/fzt.git?tag=v0.2.125#' + sha(1) + '"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    'source = "git+https://github.com/raphamorim/rio?rev=abc#' + sha(3) + '"'].join('\n');
  assert.deepEqual(lockSources(lock).map(source => source.url), ['https://forgejo.romaine.life/romaine-life/fzt', 'https://forgejo.romaine.life/romaine-life/fzt-picker', 'https://github.com/Romaine-Life/fzt.git', 'https://github.com/raphamorim/rio']);
  assert.equal(sourceRepo('https://github.com/Romaine-Life/fzt.git'), 'romaine-life/fzt');
  const held = path.resolve('plans', 'fzt.git'), to = pathToFileURL(held).href;
  assert.deepEqual(cargoRoutes(lockSources(lock), new Map([['romaine-life/fzt', held]])), [
    [`url.${to}.insteadOf`, 'https://forgejo.romaine.life/romaine-life/fzt'],
    ['url.https://forgejo.romaine.life/romaine-life/fzt-picker.insteadOf', 'https://forgejo.romaine.life/romaine-life/fzt-picker'],
    [`url.${to}.insteadOf`, 'https://github.com/Romaine-Life/fzt.git'],
    ['url.https://github.com/raphamorim/rio.insteadOf', 'https://github.com/raphamorim/rio']]);
  // The routes come after git settings the job already has, and the build's own sign-in after them.
  const env = buildEnvironment({env: {GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c'}, member: {repo: 'o/a', tag: 'v1', commit: sha(4), topics: []}, part: {toolchain: 'rust', id: 'rust'},
    dir: 'd', token: 't', plan: 'p1', gomodcache: 'g', ownCargoHome: true, routes: [['url.x.insteadOf', 'y']]});
  assert.deepEqual([env.CI_CARGO_HOME_BESIDE, env.CARGO_NET_GIT_FETCH_WITH_CLI, env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1], ['1', 'true', '2', 'a.b', 'url.x.insteadOf', 'y']);
  assert.deepEqual(addGitConfig(env, [['url.x.insteadOf', 'y'], ['http.z.extraheader', 'w']]), {GIT_CONFIG_KEY_2: 'http.z.extraheader', GIT_CONFIG_VALUE_2: 'w', GIT_CONFIG_COUNT: '3'});
});

const input = (bytes, id = 'p1') => ({id, digest: hash(bytes)});
const planText = (members, over = {}) => Buffer.from(JSON.stringify({version: 1, id: 'p1', repo: 'o/lib', head: sha(2), members, ...over}));

test('the plan is the one dispatched, for this run, and every prebuilt member is described whole', () => {
  const clone = anvilClone();
  try {
    const bytes = planText([clone.member, {repo: 'o/mod', prebuild: false}]);
    const plan = parsePlan(bytes, input(bytes), {repository: 'o/lib', sha: sha(2)});
    assert.deepEqual(plan.members.map(member => member.repo), ['o/app', 'o/mod']);
    assert.deepEqual(parseInput('{"id":"p1","digest":"' + hash(bytes) + '"}'), input(bytes));
    for (const [text, why] of [['{}', /needs id, digest/], ['{"id":"../x","digest":"' + 'a'.repeat(64) + '"}', /isn't a plan/], ['{"id":"p","digest":"x"}', /SHA-256/], ['nope', /isn't JSON/]]) assert.throws(() => parseInput(text), why);
    assert.throws(() => parsePlan(bytes, {id: 'p1', digest: 'a'.repeat(64)}), /isn't the one dispatched/);
    assert.throws(() => parsePlan(bytes, input(bytes), {repository: 'o/other'}), /the plan is o\/lib's, dispatched in o\/other/);
    assert.throws(() => parsePlan(bytes, input(bytes), {sha: sha(3)}), /the branch moved/);
    const refused = (members, why, over) => { const text = planText(members, over); assert.throws(() => parsePlan(text, input(text)), why); };
    refused([clone.member], /calls itself q/, {id: 'q'});
    refused([clone.member], /version 2/, {version: 2});
    refused([clone.member, clone.member], /in the plan twice/);
    refused([{...clone.member, tag: undefined}], /needs tag/);
    refused([{...clone.member, commit: 'abc'}], /commit "abc" isn't a full commit id/);
    refused([{...clone.member, author: {...clone.member.author, date: '2026-12-01'}}], /git's raw/);
    refused([{...clone.member, committer: {...clone.member.committer, name: 'a <b>'}}], /can't be a git identity/);
    refused([{...clone.member, files: [{path: '../x', mode: '100644', content: ''}]}], /repository-relative/);
    refused([{...clone.member, files: [{path: 'x', mode: '120000', content: ''}]}], /mode/);
    refused([{...clone.member, files: [{path: 'x', mode: '100644', content: 'not base64!'}]}], /base64/);
    refused([{...clone.member, extra: 1}], /unknown field extra/);
    refused([{repo: 'o/app', prebuild: 'yes'}], /true or false/);
  } finally { clone.remove(); }
});

test("the plan is read from anvil with the read token as the module proxy takes it", async () => {
  const bytes = Buffer.from('{"version":1}');
  const fetch = async (url, options) => {
    assert.equal(url, `${anvil}/prebuild/p1.json`);
    assert.equal(options.headers.Authorization, `Basic ${Buffer.from('x:read-token').toString('base64')}`);
    return {ok: true, arrayBuffer: async () => bytes};
  };
  assert.deepEqual(await fetchPlan({id: 'p1'}, {token: 'read-token', fetch}), bytes);
  await assert.rejects(fetchPlan({id: 'p1'}, {token: 'read-token', fetch: async () => ({ok: false, status: 410})}), /HTTP 410 \(it no longer holds the plan/);
  await assert.rejects(fetchPlan({id: 'p1'}, {}), /read token/);
});

const goReleaser = 'version: 2\nbuilds:\n  - id: app\n    main: ./cmd/app\n    binary: "app-{{ .Os }}-{{ .Arch }}"\n    targets: [windows_amd64_v1]\n    ldflags: "-X main.version={{ .Env.VERSION }}"\n  - id: dll\n    main: ./dll\n    buildmode: c-shared\n    binary: app\n    targets: [windows_amd64_v1]\n    ldflags: "-X main.version={{ .Env.VERSION }}"\n';

test("a member's attested fingerprint is the one its release run computes at the planned tag", () => {
  const dir = temp('member'), from = process.cwd(), saved = {...process.env};
  try {
    const checkout = path.join(dir, '_prebuild', 'o', 'app');
    fs.mkdirSync(checkout, {recursive: true});
    files(checkout, {'go.mod': 'module example.com/app\n\ngo 1.26.1\n\ntoolchain go1.26.4\n', '.goreleaser.yaml': goReleaser, 'cmd/app/main.go': 'package main\n\nvar version string\n\nfunc main() {}\n', 'dll/main.go': 'package main\n\nvar version string\n\nfunc main() {}\n'});
    git(checkout, ['init', '-q']); git(checkout, ['add', '.']); git(checkout, ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-qm', 'x']);
    const member = {repo: 'o/app', topics: ['ci-go', 'ci-release', 'release-go', 'app'], tag: 'v0.3.7', commit: sha(4)};
    const [read] = readReleases([member], dir);
    assert.deepEqual(read.release.parts.map(part => [part.id, part.runner]), [['go', 'ubuntu-latest'], ['go-windows-amd64-c-shared', 'windows-latest']]);
    assert.equal(read.release.go, '1.26.4');
    assert.equal(process.cwd(), from);
    // The release run of the pushed commit: its own topics from Forgejo, its own repository's name.
    process.chdir(checkout);
    process.env.GITHUB_REPOSITORY = 'o/app';
    const cfg = config('o/app', member.topics);
    assert.equal(read.release.fingerprint, buildFingerprint({cfg, version: 'v0.3.7', plan: releasePlan(cfg)}));
    assert.notEqual(read.release.fingerprint, buildFingerprint({cfg, version: 'v0.3.8', plan: releasePlan(cfg)}));
    // Its inputs' digests are the release's own, so a release that misses can name what differs.
    const inputs = buildInputs({cfg, version: 'v0.3.7', plan: releasePlan(cfg)});
    assert.deepEqual(read.release.inputs, inputDigests(inputs));
    assert.deepEqual(Object.keys(read.release.inputs), ['files', 'parts', 'patterns', 'repository', 'settings', 'stamp', 'suite', 'topics', 'version']);
    assert.deepEqual(differing(read.release.inputs, inputDigests(buildInputs({cfg, version: 'v0.3.8', plan: releasePlan(cfg)}))), ['stamp']);
    // A module builds nothing; a release that can't be read builds after landing, saying why.
    assert.match(memberRelease({...member, topics: ['ci-go', 'ci-release', 'release-module']}).skip, /module/);
    process.chdir(from);
    assert.match(readReleases([{...member, repo: 'o/missing'}], dir)[0].release.skip, /can't be read/);
  } finally { process.chdir(from); process.env = saved; fs.rmSync(dir, {recursive: true, force: true}); }
});

test('each runner builds what its members need there, with one Go and one Rust, and a member needing another builds after landing', () => {
  const part = (id, toolchain, runner, extra = {}) => ({id, toolchain, runner, target: '', features: '', noDefault: false, ...extra});
  const entry = (repo, release) => ({member: {repo}, release});
  const {chosen, skipped, runners} = assign([
    entry('o/a', {parts: [part('go', 'go', 'ubuntu-latest'), part('go-windows-amd64-c-shared', 'go', 'windows-latest')], fingerprint: 'fa', go: '1.26.1'}),
    entry('o/b', {parts: [part('go', 'go', 'ubuntu-latest')], fingerprint: 'fb', go: '1.26.1'}),
    entry('o/c', {parts: [part('go', 'go', 'ubuntu-latest')], fingerprint: 'fc', go: '1.26.8'}),
    entry('o/d', {parts: [part('go', 'go', 'ubuntu-latest'), part('rust-x86_64-pc-windows-msvc', 'rust', 'windows-latest', {installTarget: 'x86_64-pc-windows-msvc'})], fingerprint: 'fd', go: '1.26.1', rust: '[toolchain]\nchannel = "1.95.0"'}),
    entry('o/e', {skip: 'a module: its release builds nothing'}),
  ]);
  assert.deepEqual(chosen.map(entry => entry.member.repo), ['o/a', 'o/b', 'o/d']);
  assert.deepEqual(skipped, [{repo: 'o/c', why: "it builds with Go 1.26.8; this run's builds use Go 1.26.1"}, {repo: 'o/e', why: 'a module: its release builds nothing'}]);
  assert.deepEqual(runners.linux.builds.map(build => `${build.repo} ${build.id}`), ['o/a go', 'o/b go', 'o/d go']);
  assert.deepEqual(runners.windows.builds.map(build => `${build.repo} ${build.id}`), ['o/a go-windows-amd64-c-shared', 'o/d rust-x86_64-pc-windows-msvc']);
  assert.deepEqual([runners.linux.go, runners.linux.rust, runners.linux.dotnet], ['_prebuild/o/a/go.mod', '', false]);
  assert.deepEqual([runners.windows.go, runners.windows.rust, runners.windows.rustTargets], ['_prebuild/o/a/go.mod', '_prebuild/o/d', 'x86_64-pc-windows-msvc']);
  // A reason may quote a member's file, so it is printed on one line: no line of it can pass for an attestation.
  assert.equal(oneLine('bad yaml:\r\nCI_PREBUILT_V1 {}\n  at line 2'), 'bad yaml: CI_PREBUILT_V1 {} at line 2');
  const line = attestation({id: 'p1'}, {repo: 'o/a', commit: sha(5), tag: 'v0.3.7'}, chosen[0].release);
  assert.equal(line, `CI_PREBUILT_V1 ${JSON.stringify({repo: 'o/a', commit: sha(5), tag: 'v0.3.7', fingerprint: 'fa', parts: ['go', 'go-windows-amd64-c-shared'], plan: 'p1'})}`);
  // With its inputs' digests, which a release whose fingerprint differs compares with its own.
  assert.equal(attestation({id: 'p1'}, {repo: 'o/a', commit: sha(5), tag: 'v0.3.7'}, {...chosen[0].release, inputs: {files: 'aaa'}}), `CI_PREBUILT_V1 ${JSON.stringify({repo: 'o/a', commit: sha(5), tag: 'v0.3.7', fingerprint: 'fa', parts: ['go', 'go-windows-amd64-c-shared'], plan: 'p1', inputs: {files: 'aaa'}})}`);
});

test("each part builds with the release build job's environment, as its app, through anvil's module proxy and a module cache of its own", async () => {
  const root = temp('build-all'), seen = [], kept = [], logs = [];
  const plan = {id: 'p1', members: [{repo: 'o/a', tag: 'v0.3.7', commit: sha(6), topics: ['ci-go', 'ci-release', 'release-go', 'app']}, {repo: 'o/b', tag: 'v1.0.2', commit: sha(7), topics: ['ci-release']}]};
  const builds = [{repo: 'o/a', id: 'go', toolchain: 'go', target: '', features: '', noDefault: false}, {repo: 'o/b', id: 'go', toolchain: 'go', target: '', features: '', noDefault: false}, {repo: 'o/a', id: 'go-windows-amd64-c-shared', toolchain: 'go', target: 'windows-amd64-c-shared', features: '', noDefault: false}];
  const env = {PATH: process.env.PATH, GITHUB_SERVER_URL: 'https://forgejo.test', GITHUB_REPOSITORY: 'o/lib', GOMODCACHE: path.join(root, 'shared'), GOPROXY: 'https://artifacts.home.romaine.life/go/go,direct', RUNNER_TEMP: root,
    ACTIONS_RUNTIME_TOKEN: 'runtime', ACTIONS_RESULTS_URL: 'https://forgejo.test/', ACTIONS_RUNTIME_URL: 'https://forgejo.test/', ACTIONS_CACHE_URL: 'https://forgejo.test/'};
  try {
    await assert.rejects(buildAll({plan, builds, root, env, token: async () => 'read', log: line => logs.push(line),
      run: async (dir, buildEnv) => { seen.push({dir, env: buildEnv}); if (buildEnv.GITHUB_REPOSITORY === 'o/b') throw new Error('build.mjs exited 1'); },
      keep: async (name, dir) => { kept.push([name, dir]); return kept.length; }}), /these builds failed: o\/b go/);
    // The failed app is reported, and the builds after it still ran and were kept.
    assert.deepEqual(kept.map(([name]) => name), ['prebuilt-o.a-go', 'prebuilt-o.a-go-windows-amd64-c-shared']);
    assert.equal(kept[0][1], path.join(path.resolve(root, '_prebuild', 'o', 'a'), 'dist'));
    const [first] = seen;
    assert.equal(first.dir, path.resolve(root, '_prebuild', 'o', 'a'));
    for (const [name, value] of Object.entries({VERSION: 'v0.3.7', RELEASE_TOOLCHAIN: 'go', RELEASE_PART: 'go', RELEASE_TARGET: '', RELEASE_FEATURES: '', RELEASE_NO_DEFAULT: 'false',
      DEPENDENCY_TOKEN: 'read', PRIVATE_GO_TOKEN: 'read', PRIVATE_GIT_TOKEN: 'read', GITHUB_REPOSITORY: 'o/a', CI_REPOSITORY: 'o/a', GITHUB_SHA: sha(6), SOURCE_SHA: sha(6),
      GITHUB_SERVER_URL: 'https://forgejo.test', CI_TOPICS: JSON.stringify(plan.members[0].topics), GONOPROXY: 'anvil.invalid', GOMODCACHE: path.join(root, 'prebuild-gomodcache')})) assert.equal(first.env[name], value, name);
    assert.equal(first.env.GOPROXY, `https://x:read@merge-queue.home.romaine.life/goproxy/p1|${pathToFileURL(path.join(root, 'shared', 'cache', 'download')).href}|https://artifacts.home.romaine.life/go/go|direct`);
    assert.equal(seen[2].env.RELEASE_TARGET, 'windows-amd64-c-shared');
    // With no crate held at a predicted tag, Cargo's home and git's settings are the runner's.
    assert.equal(first.env.CARGO_HOME, undefined);
    assert.equal(first.env.CI_CARGO_HOME_BESIDE, undefined);
    assert.equal(first.env.GIT_CONFIG_COUNT, undefined);
    // No build sees the runner's artifact or cache service: only the loop keeps files, after the build.
    for (const {env: buildEnv} of seen) for (const name of ['ACTIONS_RUNTIME_TOKEN', 'ACTIONS_RESULTS_URL', 'ACTIONS_RUNTIME_URL', 'ACTIONS_CACHE_URL']) assert.equal(buildEnv[name], undefined, name);
    assert.equal(env.ACTIONS_RUNTIME_TOKEN, 'runtime', 'the loop keeps its own');
    assert.match(logs.join('\n'), /::error::o\/b go: build\.mjs exited 1/);
    assert.equal(goProxy({plan: 'p 1', token: 'a/b'}), 'https://x:a%2Fb@merge-queue.home.romaine.life/goproxy/p%201|https://artifacts.home.romaine.life/go/go|direct');
  } finally { fs.rmSync(root, {recursive: true, force: true}); }
});

test('the read token is made again before it is an hour old', async () => {
  let clock = 0, made = 0;
  const token = readToken({mint: async () => `t${++made}`, now: () => clock});
  const log = console.log; console.log = () => {};
  try {
    assert.equal(await token(), 't1');
    clock = 39 * 60e3; assert.equal(await token(), 't1');
    clock = 41 * 60e3; assert.equal(await token(), 't2');
  } finally { console.log = log; }
});

// A child that exits without reading its input (git refusing at once, or one that reads no
// stdin) must fail the call with its own words, never leave a write to a closed pipe behind it
// (the EPIPE that failed suite-tests-linux after the test above had ended).
test('a process that exits without reading its input fails the call with what it said; one that reads none gets no stdin', async () => {
  const big = Buffer.alloc(4 << 20, 120);
  await assert.rejects(spawnWith(process.execPath, ['-e', 'process.exit(0)'], {input: big, name: 'quitter'}), /quitter: exited before reading its input \(EPIPE|EOF|ECONNRESET/);
  await assert.rejects(spawnWith(process.execPath, ['-e', 'console.error("fatal: bad object"); process.exit(128)'], {input: big, name: 'git hash-object'}), /git hash-object: exit 128: fatal: bad object/);
  assert.equal(await spawnWith(process.execPath, ['-e', 'let n = 0; process.stdin.on("data", c => n += c.length).on("end", () => console.log(n))'], {input: big}), String(big.length));
  // With no input the child's stdin is closed from the start: nothing is written to it.
  assert.equal(await spawnWith(process.execPath, ['-e', 'process.stdin.on("data", () => process.exit(9)).on("end", () => console.log("eof"))']), 'eof');
  await assert.rejects(spawnWith('no-such-command-for-this-test', []), /ENOENT/);
});

// A set's plan (MQ-13), written by merge-queue's own planner (its TestSetPlannedCommitsAreTheOnes
// GroupMjsMakesAgain, newSetFix): romaine-life/example#1 is the set's root, mid#1 and app#1 its
// other members, each planned as its landing makes it, its pull request's change and its bumps in
// one commit on main, authored by the pull request's opener and carrying the landing's and the
// prebuild's trailers. The origin it was planned on is in the fixture, each repository's main as
// a bundle, so the commits made again here are the ones anvil holds.
const setFixture = JSON.parse(fs.readFileSync(new URL('./fixtures/anvil-set-plan.json', import.meta.url), 'utf8'));
function setOrigin() {
  const root = temp('anvil-set-origin');
  for (const [repo, bundle] of Object.entries(setFixture.origins)) {
    const bare = path.join(root, ...repo.split('/')) + '.git', file = path.join(root, `${repo.replace('/', '~')}.bundle`);
    fs.writeFileSync(file, Buffer.from(bundle, 'base64'));
    fs.mkdirSync(bare, {recursive: true});
    git(bare, ['init', '--bare', '-q', '-b', 'main']);
    git(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    git(bare, ['fetch', '-q', file, 'main:main']);
  }
  return {root, url: repo => pathToFileURL(path.join(root, ...repo.split('/')) + '.git').href, remove: () => fs.rmSync(root, {recursive: true, force: true})};
}

test("a set's members' planned commits, each its pull request's change with its bumps, are made again here as anvil holds them", async () => {
  const origin = setOrigin(), dir = temp('set-members');
  try {
    const bytes = Buffer.from(setFixture.plan), plan = parsePlan(bytes, parseInput(setFixture.input), {repository: 'romaine-life/example', sha: setFixture.head});
    const members = plan.members.filter(member => member.prebuild);
    assert.deepEqual(members.map(member => member.repo), ['romaine-life/app', 'romaine-life/mid']);
    for (const member of members) {
      // Its pull request's opener wrote it; merge-queue committed it, at the plan's date.
      assert.equal(member.author.name, 'nelson');
      assert.equal(member.committer.name, 'merge-queue');
      assert.equal(member.author.date, member.committer.date);
      // The landing's trailer (scan passes over it) and the prebuild's (findAnvil, batch.mjs), one block.
      assert.match(member.message, new RegExp(`\n\nAnvil-Landing: romaine-life/example#1\nAnvil-Prebuilt: romaine-life/example@${setFixture.head}\n$`));
      assert.equal(git(origin.root, ['--git-dir', path.join(origin.root, ...member.repo.split('/')) + '.git', 'rev-parse', 'main']), member.parent, `${member.repo}'s parent is its main`);
    }
    // Each carries its pull request's change, not only its bumps.
    const file = (repo, name) => Buffer.from(members.find(member => member.repo === repo).files.find(entry => entry.path === name).content, 'base64').toString('utf8');
    assert.match(file('romaine-life/mid', 'mid.go'), /example\.V\(\) \+ 1/);
    assert.match(file('romaine-life/mid', 'go.mod'), /github\.com\/romaine-life\/example v0\.1\.1/);
    assert.match(file('romaine-life/app', 'go.mod'), /github\.com\/romaine-life\/mid v0\.1\.1/);
    await recreateAll(members, {root: dir, url: origin.url, limit: 2});
    for (const member of members) assert.equal(git(path.join(dir, '_prebuild', ...member.repo.split('/')), ['rev-parse', 'HEAD']), member.commit, `${member.repo} made again`);
  } finally { origin.remove(); fs.rmSync(dir, {recursive: true, force: true}); }
});

// A plan holding a crate at a predicted tag builds with Cargo's home of the prebuild's own, so that
// tag never enters the runner's shared caches; one holding none uses the runner's (join-ci-review).
// The rust suite keeps that home with the build folder copy it claims (ORD-42; cache.test.mjs).
test("Cargo's home is the prebuild's own only while a crate is held at a predicted tag", async () => {
  const root = temp('build-all-cargo'), seen = [];
  const lock = `version = 4\n\n[[package]]\nname = "lib"\nversion = "0.1.0"\nsource = "git+https://forgejo.test/o/lib.git?tag=v0.1.1#${sha(9)}"\n`;
  const dir = path.join(root, '_prebuild', 'o', 'app');
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'Cargo.lock'), lock);
  spawnSync('git', ['init', '-q'], {cwd: dir});
  spawnSync('git', ['add', 'Cargo.lock'], {cwd: dir});
  const plan = {id: 'p2', library: {repo: 'o/lib', commit: sha(9), parent: sha(8), tree: sha(7), tag: 'v0.1.1'},
    members: [{repo: 'o/app', tag: 'v0.2.0', commit: sha(6), topics: ['ci-release', 'ci-rust', 'app'], files: [{path: 'Cargo.lock', content: Buffer.from(lock).toString('base64')}]}]};
  const builds = [{repo: 'o/app', id: 'rust-x86_64-pc-windows-msvc', toolchain: 'rust', target: 'x86_64-pc-windows-msvc', features: '', noDefault: false}];
  const env = {PATH: process.env.PATH, GITHUB_SERVER_URL: 'https://forgejo.test', GITHUB_REPOSITORY: 'o/lib', RUNNER_TEMP: root};
  try {
    await buildAll({plan, builds, root, env, token: async () => 'read', log: () => {},
      run: async (_, buildEnv) => { seen.push(buildEnv); }, keep: async () => 1});
    assert.equal(seen[0].CI_CARGO_HOME_BESIDE, '1');
    assert.equal(seen[0].CARGO_HOME, undefined, "the build sets it, for the build folder copy it claims");
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
