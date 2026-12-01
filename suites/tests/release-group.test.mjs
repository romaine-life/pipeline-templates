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
import {buildFingerprint} from '../release/prior-build.mjs';
import {anvil, assign, attestation, oneLine, buildAll, fetchPlan, goProxy, memberRelease, parseInput, parsePlan, readReleases, readToken, recreate, recreateAll, spawnWith} from '../release/group.mjs';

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
