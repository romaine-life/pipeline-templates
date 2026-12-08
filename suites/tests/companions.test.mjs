import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import YAML from 'yaml';
import {request, suites} from '../lib.mjs';
import {parseCompanions, readCompanions} from '../companions.mjs';
import {companionModules, goCompanions} from '../go/companions.mjs';
import {cargoCompanions, cargoNodes, companionPatch} from '../rust/companions.mjs';
import {decide, parseArguments} from '../decide.mjs';
import {config} from '../config.mjs';
import {cCompanions, inSets} from '../inputs.mjs';
import {settingTopics, setsTopic} from '../topics.mjs';
import {plan} from '../reuse.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const F = 'forgejo.romaine.life/romaine-life';

// A fake Forgejo API: dependencies[`owner/name#n`] lists an issue's dependencies, pulls the same
// key's head. It serves a list a page at a time, two items to a page, as a capped server would.
// topics[`owner/name`] is a repository's topics; one not named carries anvil-sets.
async function fakeForgejo({dependencies = {}, pulls = {}, topics = {}}, use) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push({path: url.pathname + url.search, auth: req.headers.authorization});
    const reply = (status, body) => { res.writeHead(status, {'Content-Type': 'application/json'}); res.end(JSON.stringify(body)); };
    let match = url.pathname.match(/^\/api\/v1\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/dependencies$/);
    if (match) {
      const page = Number(url.searchParams.get('page')), all = dependencies[`${match[1]}#${match[2]}`] || [];
      assert.equal(url.searchParams.get('limit'), '50');
      return reply(200, all.slice((page - 1) * 2, page * 2));
    }
    match = url.pathname.match(/^\/api\/v1\/repos\/([^/]+\/[^/]+)\/topics$/);
    if (match) return reply(200, {topics: topics[match[1]] ?? ['anvil-sets']});
    match = url.pathname.match(/^\/api\/v1\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/);
    if (match && pulls[`${match[1]}#${match[2]}`]) return reply(200, {number: Number(match[2]), head: {sha: pulls[`${match[1]}#${match[2]}`]}});
    reply(404, {message: 'not found'});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await use(`http://127.0.0.1:${server.address().port}`, seen); }
  finally { await new Promise(resolve => server.close(resolve)); }
}
// A dependency as Forgejo's API gives it: an issue, with pull_request when it is one.
const pr = (full_name, number, state = 'open', merged = false) => ({number, state, title: 't', repository: {full_name}, pull_request: {merged}});
const issue = (full_name, number) => ({number, state: 'open', title: 't', repository: {full_name}, pull_request: null});

test("a pull request's companions are the open pull requests of other repositories it depends on, and theirs in turn", async () => {
  await fakeForgejo({
    dependencies: {
      'romaine-life/at-terminal#5': [issue('romaine-life/at-terminal', 2), pr('romaine-life/at-protocol', 3), pr('romaine-life/at-terminal', 4), pr('romaine-life/logline', 9, 'closed', true), pr('romaine-life/fzt', 8, 'closed')],
      // Back to the tested pull request, which is no companion of itself.
      'romaine-life/at-protocol#3': [pr('romaine-life/at-tmux', 7), pr('romaine-life/at-terminal', 5)],
      // A stack in the tested repository isn't followed.
      'romaine-life/at-terminal#4': [pr('romaine-life/never-read', 1)],
    },
    pulls: {'romaine-life/at-protocol#3': sha(3), 'romaine-life/at-tmux#7': sha(7)},
  }, async (base, seen) => {
    const found = await readCompanions({repo: 'romaine-life/at-terminal', number: 5, token: 'read-token', base});
    assert.deepEqual(found, [{repo: 'romaine-life/at-protocol', number: 3, sha: sha(3)}, {repo: 'romaine-life/at-tmux', number: 7, sha: sha(7)}]);
    assert.ok(seen.every(call => call.auth === 'token read-token'));
    // Five dependencies are three pages, the last empty; at-terminal#4 is never asked.
    assert.deepEqual(seen.filter(call => call.path.includes('at-terminal/issues/5/')).map(call => call.path.replace(/^.*\?/, '')), ['limit=50&page=1', 'limit=50&page=2', 'limit=50&page=3', 'limit=50&page=4']);
    assert.ok(!seen.some(call => call.path.includes('/at-terminal/issues/4/')));
    assert.ok(!seen.some(call => call.path.includes('never-read')));
  });
});

test('a pull request with no dependencies has no companions, from one read', async () => {
  await fakeForgejo({}, async (base, seen) => {
    assert.deepEqual(await readCompanions({repo: 'romaine-life/tuimail', number: 1, token: 't', base, get: request}), []);
    assert.deepEqual(seen.map(call => call.path), ['/api/v1/repos/romaine-life/tuimail/issues/1/dependencies?limit=50&page=1']);
  });
});

test("a set's dependency the token can't read, or two pull requests of one repository, is refused", async () => {
  // Forgejo hides a dependency the token can't read as an issue titled HIDDEN with no repository.
  await fakeForgejo({dependencies: {'romaine-life/at-terminal#5': [{number: 0, title: 'HIDDEN', state: 'open', repository: null, pull_request: null}]}}, async base => {
    await assert.rejects(readCompanions({repo: 'romaine-life/at-terminal', number: 5, token: 't', base}), /at-terminal#5 depends on an issue the job's token can't read/);
  });
  await fakeForgejo({
    dependencies: {'romaine-life/at-terminal#5': [pr('romaine-life/at-protocol', 3), pr('romaine-life/at-tmux', 7)], 'romaine-life/at-tmux#7': [pr('romaine-life/at-protocol', 4)]},
    pulls: {'romaine-life/at-protocol#3': sha(3), 'romaine-life/at-tmux#7': sha(7), 'romaine-life/at-protocol#4': sha(4)},
  }, async base => {
    await assert.rejects(readCompanions({repo: 'romaine-life/at-terminal', number: 5, token: 't', base}), /romaine-life\/at-protocol#4 and romaine-life\/at-protocol#3 are both in .*one pull request per repository/);
  });
  // The tested repository reached again through another repository.
  await fakeForgejo({
    dependencies: {'romaine-life/at-terminal#5': [pr('romaine-life/at-protocol', 3)], 'romaine-life/at-protocol#3': [pr('romaine-life/at-terminal', 6)]},
    pulls: {'romaine-life/at-protocol#3': sha(3), 'romaine-life/at-terminal#6': sha(6)},
  }, async base => {
    await assert.rejects(readCompanions({repo: 'romaine-life/at-terminal', number: 5, token: 't', base}), /at-terminal#6 and romaine-life\/at-terminal#5 are both/);
  });
});

test('the companions the scope job gives the test jobs are checked', () => {
  assert.deepEqual(parseCompanions(''), []);
  assert.deepEqual(parseCompanions(undefined), []);
  assert.deepEqual(parseCompanions('[]'), []);
  const one = {repo: 'romaine-life/logline', number: 2, sha: sha(2)};
  assert.deepEqual(parseCompanions(JSON.stringify([one])), [one]);
  for (const [text, error] of [
    ['{', /aren't JSON/], ['{}', /must be a list/],
    [JSON.stringify([{...one, sha: 'main'}]), /companions\[0\] must be/],
    [JSON.stringify([{...one, extra: 1}]), /companions\[0\] must be/],
    [JSON.stringify([one, {...one, number: 3}]), /name a repository twice/],
  ]) assert.throws(() => parseCompanions(text), error, text);
});

const lock = `version = 4

[[package]]
name = "logline"
version = "0.3.0"
source = "git+https://forgejo.romaine.life/romaine-life/logline.git?tag=v0.3.0#${sha(9)}"

[[package]]
name = "tuimail"
version = "1.0.0"
dependencies = ["logline"]
`;

test("a companion's crates are its Cargo.toml packages, and a workspace is patched with the ones its lock names", () => {
  const files = {'Cargo.toml': '[workspace]\nmembers = ["rust", "tools/gen"]\n', 'rust/Cargo.toml': '[package]\nname = "logline"\nversion = "0.3.0"\n', 'tools/gen/Cargo.toml': '[package]\nname = "logline-gen"\nversion = "0.1.0"\n', 'go.mod': 'module x\n'};
  const companion = {repo: 'romaine-life/logline', dir: path.resolve('/clones/logline')};
  const nodes = cargoNodes(companion, Object.keys(files), file => files[file], 'forgejo.romaine.life');
  assert.deepEqual(nodes.map(node => [node.key, node.dir]), [[`${F}/logline#logline`, path.join(companion.dir, 'rust')], [`${F}/logline#logline-gen`, path.join(companion.dir, 'tools/gen')]]);
  // logline-gen isn't in the lock, so it isn't patched (cargo would warn of an unused patch).
  const {text, nodes: patched} = companionPatch(lock, nodes, 'romaine-life/tuimail');
  assert.equal(text, `[patch."https://forgejo.romaine.life/romaine-life/logline.git"]\nlogline = { path = ${JSON.stringify(path.join(companion.dir, 'rust').split(path.sep).join('/'))} }\n`);
  assert.deepEqual(patched.map(node => node.key), [`${F}/logline#logline`]);
  assert.equal(companionPatch(lock, [{key: `${F}/fzt#fzt`, repo: 'romaine-life/fzt', dir: '/x'}], 'romaine-life/tuimail').text, '');
  assert.throws(() => cargoNodes(companion, ['a/Cargo.toml', 'b/Cargo.toml'], () => '[package]\nname = "logline"\n', 'forgejo.romaine.life'), /a\/Cargo.toml and b\/Cargo.toml both name the crate logline/);
});

test('a go.mod builds with the companion modules it requires, and those they require', () => {
  const mod = (name, ...requires) => ({path: name, dir: name, goMod: `module ${name}\n\ngo 1.24\n\nrequire (\n${requires.map(r => `\t${r} v0.1.0\n`).join('')})\n`});
  const modules = [mod('a.example/lib', 'a.example/base'), mod('a.example/base'), mod('a.example/tool', 'a.example/lib'), mod('b.example/other')];
  assert.deepEqual(companionModules(mod('me', 'a.example/lib').goMod, modules).map(module => module.path), ['a.example/lib', 'a.example/base']);
  assert.deepEqual(companionModules(mod('me', 'c.example/x').goMod, modules), []);
});

// A repository with one commit of the files given, to clone a companion from.
function repository(dir, files) {
  const git = (...args) => { const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {cwd: dir, encoding: 'utf8'}); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); }
  git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'fixture');
  return git('rev-parse', 'HEAD');
}

test("the test jobs clone the companions outside the checkout, and write the patch file and go.work they build with", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'companions-'));
  try {
    const head = repository(path.join(tmp, 'remote', 'logline'), {
      'go.mod': 'module forgejo.romaine.life/romaine-life/logline\n\ngo 1.25.1\n', 'rust/Cargo.toml': '[package]\nname = "logline"\nversion = "0.3.0"\n'});
    const fetched = [], url = repo => { fetched.push(repo); return pathToFileURL(path.join(tmp, 'remote', repo.split('/')[1])).href; };
    const list = [{repo: 'romaine-life/logline', number: 4, sha: head}];
    const root = path.join(tmp, 'work', 'tuimail'), clones = path.join(tmp, 'temp', 'companions'), cloned = path.join(clones, '_group', 'romaine-life', 'logline');
    fs.mkdirSync(path.join(root, 'gba'), {recursive: true});
    fs.writeFileSync(path.join(root, 'Cargo.lock'), lock);
    fs.writeFileSync(path.join(root, 'gba', 'Cargo.lock'), 'version = 4\n');
    fs.writeFileSync(path.join(root, 'go.mod'), 'module forgejo.romaine.life/romaine-life/tuimail\n\ngo 1.24\n\nrequire forgejo.romaine.life/romaine-life/logline v0.3.0\n');

    const patches = await cargoCompanions(['.', 'gba', 'missing'], {list, repo: 'romaine-life/tuimail', clones, url, root});
    assert.deepEqual([...patches.keys()], ['.']);
    assert.equal(patches.get('.'), path.join(clones, 'patch-root.toml'));
    assert.equal(fs.readFileSync(patches.get('.'), 'utf8'), `[patch."https://forgejo.romaine.life/romaine-life/logline.git"]\nlogline = { path = ${JSON.stringify(path.join(cloned, 'rust').split(path.sep).join('/'))} }\n`);
    assert.equal(fs.readFileSync(path.join(cloned, 'rust', 'Cargo.toml'), 'utf8').includes('logline'), true);

    const work = await goCompanions({list, clones, url, root});
    assert.equal(work, path.join(clones, 'go.work'));
    const rel = dir => { const relative = path.relative(clones, dir).split(path.sep).join('/'); return path.isAbsolute(relative) || relative.startsWith('../') ? relative : `./${relative}`; };
    assert.equal(fs.readFileSync(work, 'utf8'), `go 1.25.1\n\nuse (\n\t${rel(root)}\n\t${rel(cloned)}\n)\n`);
    assert.deepEqual(fetched, ['romaine-life/logline', 'romaine-life/logline']);

    // Without companions nothing is cloned or written, so the tests build as they always have.
    fetched.length = 0;
    assert.deepEqual(await cargoCompanions(['.'], {list: [], clones: path.join(tmp, 'none'), url, root}), new Map());
    assert.equal(await goCompanions({list: [], clones: path.join(tmp, 'none'), url, root}), null);
    assert.deepEqual(fetched, []);
    assert.equal(fs.existsSync(path.join(tmp, 'none')), false);
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
});

// A repository with a base commit and a change on top of it, as a PR's base and head.
function change(files, changed) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companions-decide-'));
  const base = repository(dir, files);
  for (const [file, text] of Object.entries(changed)) fs.writeFileSync(path.join(dir, file), text);
  const git = (...args) => spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], {cwd: dir, encoding: 'utf8'}).stdout.trim();
  git('add', '.'); git('commit', '-qm', 'change');
  return {dir, base, head: git('rev-parse', 'HEAD'), remove: () => fs.rmSync(dir, {recursive: true, force: true})};
}

test("a companion's head is in the tests' fingerprints, and its tests run whatever the pull request's own files changed", async () => {
  const topics = ['ci-go', 'go-test-linux'];
  const repo = change({'go.mod': 'module example.com/probe\n\ngo 1.24\n', 'main.go': 'package main\n\nfunc main() {}\n', 'README.md': '# Probe\n'}, {'README.md': '# Probe\n\nMore.\n'});
  const from = process.cwd(), saved = process.env.CI_TOPICS;
  try {
    const companions = [{repo: 'romaine-life/logline', number: 4, sha: sha(4)}];
    const at = list => decide({dir: repo.dir, base: repo.base, head: repo.head, repository: 'test/decide', topics, companions: list});
    const none = await at([]), one = await at(companions), pushed = await at([{...companions[0], sha: sha(5)}]);
    const fingerprints = decided => Object.fromEntries(Object.entries(decided.suites.go.checks).map(([key, entry]) => [key, entry.fingerprint]));
    // Only the tests build with companions: the format check's fingerprint is the same.
    assert.equal(fingerprints(one)['go.format/ubuntu-latest'], fingerprints(none)['go.format/ubuntu-latest']);
    assert.notEqual(fingerprints(one)['go.test/ubuntu-latest'], fingerprints(none)['go.test/ubuntu-latest']);
    assert.notEqual(fingerprints(pushed)['go.test/ubuntu-latest'], fingerprints(one)['go.test/ubuntu-latest']);
    // A README change runs no test alone; with a companion it does, and the test job gets the companions.
    assert.equal(none.suites.go.outputs.test, 'false');
    assert.equal(none.suites.go.outputs.companions, '[]');
    assert.equal(one.suites.go.outputs.test, 'true');
    assert.equal(one.suites.go.outputs['test-linux'], 'true');
    assert.deepEqual(JSON.parse(one.suites.go.outputs.companions), companions);
    assert.equal(one.suites.default.outputs.companions, undefined);
    // The scope job's reuse plan fingerprints the same.
    process.chdir(repo.dir);
    process.env.CI_TOPICS = JSON.stringify(topics);
    const planned = await plan('go', config('test/decide', topics), {repository: 'test/decide', companions, url: 'http://pass.invalid', get: () => { throw new Error('no pass to read'); }, cache: {get: async () => null}});
    assert.deepEqual(Object.fromEntries(Object.entries(planned.checks).map(([key, entry]) => [key, entry.fingerprint])), fingerprints(one));
  } finally {
    process.chdir(from);
    if (saved === undefined) delete process.env.CI_TOPICS; else process.env.CI_TOPICS = saved;
    repo.remove();
  }
});

test('decide reads the companions from a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'companions-args-'));
  try {
    const file = path.join(dir, 'companions.json'), companions = [{repo: 'romaine-life/logline', number: 4, sha: sha(4)}];
    fs.writeFileSync(file, JSON.stringify(companions));
    const args = ['--dir', dir, '--base', sha(1), '--head', sha(2), '--repo', 'o/r', '--topics', 'ci-go'];
    assert.deepEqual(parseArguments([...args, '--companions', file]).companions, companions);
    assert.equal(parseArguments(args).companions, undefined);
    fs.writeFileSync(file, '[{"repo":"o/r"}]');
    assert.throws(() => parseArguments([...args, '--companions', file]), /companions\[0\] must be/);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

// The scope job reads the companions with the job's read token and gives them to every test job,
// a native run's from its scope job and a planned run's from the plan.
test("the go and rust suites read the companions in the scope job and build each test job with them", () => {
  for (const [suite, token] of [['go', 'PRIVATE_GO_TOKEN'], ['rust', 'PRIVATE_GIT_TOKEN']]) {
    const workflow = YAML.parse(fs.readFileSync(path.join(suites, suite, 'ci.yml'), 'utf8')), scope = workflow.jobs.scope;
    assert.equal(scope['enable-openid-connect'], true, suite);
    const sets = scope.steps.findIndex(step => step.id === 'sets');
    const read = scope.steps.findIndex(step => step.id === 'forgejo-read'), step = scope.steps.findIndex(step => step.id === 'scope');
    assert.ok(sets >= 0 && sets < read && read < step, suite);
    assert.deepEqual(scope.steps[sets], {run: 'node _ci/suites/inputs.mjs sets', id: 'sets'});
    // The go suite makes the read token only for a repository that takes part in sets (anvil-sets);
    // the rust suite for every one, which reads with it whether it is in a world (world.mjs).
    if (suite === 'rust') {
      assert.deepEqual(scope.steps[read], {id: 'forgejo-read', uses: './_ci/actions/forgejo-token', with: {access: 'read'}});
      assert.equal(scope.steps[step].env.READ_TOKEN, '${{ steps.forgejo-read.outputs.token }}');
    } else {
      assert.deepEqual(scope.steps[read], {id: 'forgejo-read', if: "steps.sets.outputs.in == 'true'", uses: './_ci/actions/forgejo-token', with: {access: 'read'}});
      assert.equal(scope.steps[step].env.READ_TOKEN, "${{ steps.sets.outputs.in == 'true' && steps.forgejo-read.outputs.token || '' }}");
    }
    assert.equal(scope.steps[step].env.PR, '${{ github.event.pull_request.number }}');
    assert.equal(scope.outputs.companions, '${{ steps.scope.outputs.companions }}');
    const tests = Object.values(workflow.jobs).flatMap(job => job.steps.filter(each => each.run === `node _ci/suites/${suite}/test.mjs`));
    assert.equal(tests.length, 3, suite);
    for (const each of tests) assert.deepEqual(each.env, {[token]: '${{ steps.forgejo-read.outputs.token }}', COMPANIONS: '${{ github.event.plan.outputs.companions || needs.scope.outputs.companions }}'});
  }
});

// The release suite's scope job reads them the same way on a pull request (MQ-31), and gives
// them to check-build's build and to the build fingerprint it attests; a push reads none.
test("the release suite reads the companions in its scope job, and check-build builds with them", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'release', 'ci.yml'), 'utf8')), scope = workflow.jobs.scope;
  assert.equal(scope['enable-openid-connect'], true);
  const at = id => scope.steps.findIndex(step => step.id === id);
  assert.ok(at('sets') >= 0 && at('sets') < at('forgejo-read') && at('forgejo-read') < at('scope'));
  assert.deepEqual(scope.steps[at('sets')], {run: 'node _ci/suites/inputs.mjs sets', id: 'sets', if: "github.event_name == 'pull_request'"});
  // Every pull request gets the read token: it reads whether its repository is in a world (world.mjs).
  assert.deepEqual(scope.steps[at('forgejo-read')], {id: 'forgejo-read', if: "github.event_name == 'pull_request'", uses: './_ci/actions/forgejo-token', with: {access: 'read'}});
  assert.equal(scope.steps[at('scope')].env.READ_TOKEN, "${{ github.event_name == 'pull_request' && steps.forgejo-read.outputs.token || '' }}");
  assert.equal(scope.steps[at('scope')].env.PR, '${{ github.event.pull_request.number }}');
  assert.equal(scope.outputs.companions, '${{ steps.scope.outputs.companions }}');
  const attest = scope.steps.find(step => step.run === 'node _ci/suites/release/prior-build.mjs attest');
  assert.equal(attest.env.COMPANIONS, '${{ steps.scope.outputs.companions }}');
  const build = workflow.jobs['check-build'].steps.find(step => step.run === 'node _ci/suites/release/build.mjs');
  assert.equal(build.env.COMPANIONS, '${{ github.event.plan.outputs.companions || needs.scope.outputs.companions }}');
  assert.equal(build.env.PRIVATE_GIT_TOKEN, '${{ steps.forgejo-read.outputs.token }}');
  assert.equal(build.env.PRIVATE_GO_TOKEN, '${{ steps.forgejo-read.outputs.token }}');
  // The release's own build (a merge's) has no companions to build with.
  const merge = Object.entries(workflow.jobs).filter(([name]) => name !== 'check-build').flatMap(([, job]) => (job.steps || []).filter(step => step.run === 'node _ci/suites/release/build.mjs'));
  assert.ok(merge.length > 0);
  for (const step of merge) assert.equal(step.env?.COMPANIONS, undefined);
});

// Only a repository that takes part in sets (anvil-sets) has its pull requests' companions read:
// one without it makes no read, and its tests build alone, as before sets.
test("a repository's companions are read only when it carries anvil-sets", () => {
  assert.equal(setsTopic, 'anvil-sets');
  assert.ok(settingTopics.includes(setsTopic));
  const cfg = topics => config('romaine-life/probe', topics, {files: [], read: () => null});
  assert.equal(inSets(cfg(['ci-go', 'ci-rust', setsTopic])), true);
  assert.equal(inSets(cfg(['ci-go', 'ci-rust', 'anvil-cargo'])), false);
  assert.equal(inSets(cfg(['ci-go'])), false);
  // The scope job's sets step says so from the repository's topics, with no token and no network.
  for (const [topics, want] of [[['ci-go'], 'false'], [['ci-go', setsTopic], 'true']]) {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sets-')), 'out');
    fs.writeFileSync(out, '');
    const run = spawnSync(process.execPath, [path.join(suites, 'inputs.mjs'), 'sets'], {encoding: 'utf8',
      env: {...process.env, CI_TOPICS: JSON.stringify(topics), GITHUB_REPOSITORY: 'romaine-life/probe', GITHUB_OUTPUT: out, TOKEN: '', READ_TOKEN: ''}});
    assert.equal(run.status, 0, run.stderr);
    assert.match(fs.readFileSync(out, 'utf8'), new RegExp(`^in=${want}$`, 'm'), topics.join(','));
  }
});

// The shared case (merge-queue's settopic_test.go runs the same): example#1 depends on user#1,
// in a repository carrying anvil-sets, and on lib2#1, in one that doesn't. user#1 is a companion;
// lib2#1 is none, and the job warns that Forgejo holds example#1 until lib2#1 lands or closes, in
// the words merge-queue's held status and log use (settopic_test.go outsideHold).
test("a dependency in a repository without anvil-sets is no companion, and the job says so", async () => {
  await fakeForgejo({
    dependencies: {'romaine-life/example#1': [pr('romaine-life/user', 1), pr('romaine-life/lib2', 1)]},
    pulls: {'romaine-life/user#1': sha(4), 'romaine-life/lib2#1': sha(5)},
    topics: {'romaine-life/lib2': ['ci-go']},
  }, async (base, seen) => {
    const logs = [];
    const found = await readCompanions({repo: 'romaine-life/example', number: 1, token: 't', base, log: line => logs.push(line)});
    assert.deepEqual(found, [{repo: 'romaine-life/user', number: 1, sha: sha(4)}]);
    assert.ok(logs.includes('::warning::romaine-life/example#1 depends on romaine-life/lib2#1, whose repository lacks anvil-sets: no companion, so Forgejo holds it until romaine-life/lib2#1 lands or closes'), logs.join(' | '));
    // Its links and head are never read.
    assert.ok(!seen.some(call => call.path.includes('/lib2/issues/') || call.path.includes('/lib2/pulls/')));
  });
});

// The C suite's held ports (ORD-186; kb c-world-birth-playbook): a C port of a member of the
// frozen Rust world opens held, carrying ci-c alone, and builds against the held ports it uses.
// With sameOwner a dependency on a pull request of the same owner's repository is a companion
// without anvil-sets, and its own links are followed; one of another owner still needs it.
test("with sameOwner, a dependency in a repository of the pull request's owner is a companion without anvil-sets", async () => {
  await fakeForgejo({
    dependencies: {'ix/platform#3': [pr('ix/logline', 17), pr('romaine-life/lib2', 1)], 'ix/logline#17': [pr('ix/base', 2)]},
    pulls: {'ix/logline#17': sha(1), 'ix/base#2': sha(2), 'romaine-life/lib2#1': sha(5)},
    topics: {'ix/logline': ['ci-c'], 'ix/base': ['ci-c'], 'ix/platform': ['ci-c'], 'romaine-life/lib2': ['ci-go']},
  }, async (base, seen) => {
    const logs = [];
    const found = await readCompanions({repo: 'ix/platform', number: 3, token: 't', base, log: line => logs.push(line), sameOwner: true});
    assert.deepEqual(found, [{repo: 'ix/base', number: 2, sha: sha(2)}, {repo: 'ix/logline', number: 17, sha: sha(1)}]);
    assert.ok(logs.includes('::warning::ix/platform#3 depends on romaine-life/lib2#1, whose repository lacks anvil-sets: no companion, so Forgejo holds it until romaine-life/lib2#1 lands or closes'), logs.join(' | '));
    // The owner's repositories' topics are never asked.
    assert.ok(!seen.some(call => call.path.includes('/ix/') && call.path.endsWith('/topics?limit=50')));
  });
  // Without it, as every suite but C reads them, neither is a companion.
  await fakeForgejo({
    dependencies: {'ix/platform#3': [pr('ix/logline', 17)]},
    pulls: {'ix/logline#17': sha(1)},
    topics: {'ix/logline': ['ci-c']},
  }, async base => {
    assert.deepEqual(await readCompanions({repo: 'ix/platform', number: 3, token: 't', base, log: () => {}}), []);
  });
});

test('the C suite reads companions without anvil-sets; no other suite does', () => {
  assert.equal(cCompanions('c'), true);
  for (const suite of ['go', 'rust', 'release']) assert.equal(cCompanions(suite), false);
});
