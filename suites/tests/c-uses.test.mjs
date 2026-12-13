// A C component's uses on its pull request (c/uses.mjs, ORD-154).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import YAML from 'yaml';
import {canonicalUses, checkUses, hasC, outsideConfigs, parseResolved, parseUses, placeUses, readUses, releaseUses, resolveUses, rootOf} from '../c/uses.mjs';
import {outsideList} from '../c/list.mjs';
import {fingerprint} from '../fingerprints.mjs';
import {relevant} from '../input-patterns.mjs';
import {prefixProblem, untested, worldComponent, worldRoot} from '../c/test.mjs';

const suites = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = n => String(n).repeat(40).slice(0, 40);
const digest = n => `sha256:${String(n).repeat(64).slice(0, 64)}`;
const base = 'https://forge.test';

test('a uses file names repositories alone, one a line', () => {
  assert.deepEqual(parseUses('# what platform uses\nix/alloc\n\nix/logline  # the crash log\n'), ['ix/alloc', 'ix/logline']);
  assert.deepEqual(parseUses(''), []);
  assert.deepEqual(parseUses(null), []);
  assert.throws(() => parseUses('ix/alloc v0.1.0\n'), /line 1 isn't <owner\/repo>/);
  assert.throws(() => parseUses('ix/alloc/x\n'), /isn't <owner\/repo> or a library's name/);
  // A line without a slash is a library of the world's outside list, by name.
  assert.deepEqual(readUses('ix/alloc\npcre2  # regex\n'), {components: ['ix/alloc'], libraries: ['pcre2']});
  assert.deepEqual(parseUses('ix/alloc\npcre2\n'), ['ix/alloc']);
  assert.throws(() => readUses('pcre2\nPCRE2\n'), /names PCRE2 twice/);
  assert.throws(() => parseUses('ix/alloc\nix/Alloc\n'), /names ix\/Alloc twice/);
  assert.equal(rootOf('ix/platform'), 'ix/ix');
});

// A fake Forgejo: repositories with a main and files at refs, the root's list, and the root's
// outside-list branch (outsideBranch, its commit) with its release/outside.pin (outside) and other
// files of the root there (rootFiles, path to text).
function forge({list = null, repos = {}, outsideBranch = null, outside = null, rootFiles = {}}) {
  const calls = [];
  const get = async (url, {allow404} = {}) => {
    calls.push(url);
    const {pathname, searchParams} = new URL(url);
    const parts = decodeURIComponent(pathname).replace('/api/v1/repos/', '').split('/');
    const name = `${parts[0]}/${parts[1]}`, rest = parts.slice(2);
    if (name === 'ix/ix' && rest.join('/') === 'raw/release/components') return list;
    if (name === 'ix/ix' && rest.join('/') === `branches/${outsideList.branch}`) return outsideBranch && {commit: {id: outsideBranch}};
    if (name === 'ix/ix' && rest.join('/') === 'raw/release/outside.pin') return searchParams.get('ref') === outsideBranch ? outside : null;
    if (name === 'ix/ix' && searchParams.get('ref') === outsideBranch && rest[0] === 'raw') return rootFiles[rest.slice(1).join('/')] ?? null;
    if (name === 'ix/ix' && searchParams.get('ref') === outsideBranch && rest[0] === 'contents') {
      const dir = rest.slice(1).join('/'), entries = new Map();
      for (const file of Object.keys(rootFiles).filter(file => file.startsWith(`${dir}/`))) {
        const step = file.slice(dir.length + 1).split('/')[0], at = `${dir}/${step}`;
        entries.set(at, {name: step, path: at, type: at === file ? 'file' : 'dir'});
      }
      return entries.size ? [...entries.values()] : null;
    }
    const repo = repos[name.toLowerCase()];
    if (!repo) { if (allow404) return null; throw new Error(`GET ${pathname}: HTTP 404`); }
    if (!rest.length) return {full_name: repo.name, default_branch: 'main'};
    if (rest[0] === 'branches') return {commit: {id: repo.main}};
    if (rest[0] === 'raw' && rest[1] === 'uses') {
      const text = repo.uses?.[searchParams.get('ref')];
      return text === undefined ? null : text;
    }
    throw new Error(`unexpected ${url}`);
  };
  return {get, calls};
}

test('each use resolves to a companion, then the world\'s list, then its main, and their uses in turn', async () => {
  const {get} = forge({
    list: `# the world\nix/logline v0.1.4 ${digest(7)}\n`,
    repos: {
      'ix/alloc': {name: 'ix/alloc', main: sha(1), uses: {}},
      'ix/logline': {name: 'ix/logline', main: sha(2), uses: {'v0.1.4': 'ix/alloc\nix/uniseg\n'}},
      'ix/uniseg': {name: 'ix/uniseg', main: sha(3), uses: {[sha(9)]: 'ix/alloc\n'}},
    },
  });
  const companions = [{repo: 'ix/uniseg', number: 12, sha: sha(9)}];
  const lines = [];
  const uses = await resolveUses({repo: 'ix/platform', text: 'ix/alloc\nix/logline\n', companions, token: 't', get, base, log: line => lines.push(line)});
  assert.deepEqual(uses, [
    {repo: 'ix/alloc', from: 'main', sha: sha(1)},
    {repo: 'ix/logline', from: 'list', version: 'v0.1.4', digest: digest(7)},
    {repo: 'ix/uniseg', from: 'companion', sha: sha(9)},
  ]);
  assert.match(lines.join('\n'), /ix\/ix's release\/components lists 1 component/);
  assert.match(lines.join('\n'), /uses ix\/uniseg: its pull request #12 at 999999999999 \(through ix\/logline\)/);
  // The resolution round-trips as the scope job's output.
  assert.deepEqual(parseResolved(JSON.stringify(uses)), uses);
  assert.equal(parseResolved(''), null);
  assert.throws(() => parseResolved('[{"repo":"ix/alloc","from":"main"}]'), /uses\[0\] can't be read/);
});

test('before the birth the root has no list, and every use is its main', async () => {
  const {get} = forge({repos: {'ix/alloc': {name: 'ix/alloc', main: sha(1)}}});
  const lines = [];
  assert.deepEqual(await resolveUses({repo: 'ix/platform', text: 'ix/alloc\n', token: 't', get, base, log: line => lines.push(line)}), [{repo: 'ix/alloc', from: 'main', sha: sha(1)}]);
  assert.match(lines[0], /ix\/ix has no release\/components on its main/);
  // No uses file, or an empty one, reads nothing.
  const quiet = forge({});
  assert.deepEqual(await resolveUses({repo: 'ix/platform', text: '# none\n', token: 't', get: quiet.get, base}), []);
  assert.equal(quiet.calls.length, 0);
});

test("a world component naming a library, itself or through a use, builds from the world's outside list", async () => {
  const repos = {'ix/logline': {name: 'ix/logline', main: sha(2), uses: {[sha(2)]: 'ix/alloc\npcre2\n'}}, 'ix/alloc': {name: 'ix/alloc', main: sha(1)}};
  const {get} = forge({repos, outsideBranch: sha(6), outside: 'pcre2 url https://artifacts.test/pcre2.tar.gz\n'});
  const lines = [];
  // Its own uses file names the library alone.
  assert.deepEqual(await resolveUses({repo: 'ix/composer', text: 'pcre2\n', token: 't', get, base, log: line => lines.push(line)}), [{repo: 'ix/ix', from: 'outside', sha: sha(6)}]);
  assert.match(lines.join('\n'), new RegExp(`ix/ix's release/outside.pin at its ${outsideList.branch} \\(666666666666\\)`));
  // A use names it.
  assert.deepEqual(await resolveUses({repo: 'ix/composer', text: 'ix/logline\n', token: 't', get, base, log: () => {}}), [
    {repo: 'ix/alloc', from: 'main', sha: sha(1)},
    {repo: 'ix/logline', from: 'main', sha: sha(2)},
    {repo: 'ix/ix', from: 'outside', sha: sha(6)},
  ]);
  // A pull request of the root this one depends on (a new pin) is read at its head.
  const proposed = await resolveUses({repo: 'ix/composer', text: 'pcre2\n', companions: [{repo: 'ix/ix', number: 30, sha: sha(8)}], token: 't', get, base, log: line => lines.push(line)});
  assert.deepEqual(proposed, [{repo: 'ix/ix', from: 'outside', sha: sha(8)}]);
  assert.match(lines.at(-1), /at its pull request #30/);
  // C past the fence carries its own outside.pin: no list.
  assert.deepEqual(await resolveUses({repo: 'romaine-life/ammon', text: 'pcre2\n', token: 't', get, base, log: () => {}}), []);
  // Naming no library reads no list.
  assert.deepEqual(await resolveUses({repo: 'ix/composer', text: 'ix/alloc\n', token: 't', get, base, log: () => {}}), [{repo: 'ix/alloc', from: 'main', sha: sha(1)}]);
  // The resolution round-trips as the scope job's output.
  assert.deepEqual(parseResolved(JSON.stringify(proposed)), proposed);
  // No branch to read the list from fails, saying so.
  await assert.rejects(resolveUses({repo: 'ix/composer', text: 'pcre2\n', token: 't', get: forge({}).get, base, log: () => {}}), new RegExp(`ix/ix has no branch ${outsideList.branch}`));
});

test('a use that is no repository, or the component itself, is refused', async () => {
  const {get} = forge({repos: {'ix/alloc': {name: 'ix/alloc', main: sha(1), uses: {[sha(1)]: 'ix/platform\n'}}}});
  await assert.rejects(resolveUses({repo: 'ix/platform', text: 'ix/nothing\n', token: 't', get, base, log: () => {}}), /names ix\/nothing, which isn't a repository the job can read/);
  await assert.rejects(resolveUses({repo: 'ix/platform', text: 'ix/alloc\n', token: 't', get, base, log: () => {}}), /ix\/alloc's uses names ix\/platform, the component being built/);
});

test('each use is put where Ammon reads it, cloned or pulled, and named to Ammon by --with', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'c-uses-'));
  try {
    const cloned = [], pulled = [];
    const clone = async (repos, root) => {
      for (const {repo, sha: at} of repos) {
        cloned.push(`${repo}@${at.slice(0, 1)}`);
        fs.mkdirSync(path.join(root, ...repo.split('/'), 'include'), {recursive: true});
      }
    };
    const pull = async (list, into) => {
      pulled.push(fs.readFileSync(list, 'utf8'));
      fs.mkdirSync(path.join(into, 'ix', 'logline', 'src'), {recursive: true});
      fs.writeFileSync(path.join(into, 'ix', 'logline', 'src', 'logline.c'), '');
    };
    const uses = [{repo: 'ix/alloc', from: 'main', sha: sha(1)}, {repo: 'ix/logline', from: 'list', version: 'v0.1.4', digest: digest(7)}];
    const args = await placeUses(uses, {folder, clone, pull});
    assert.deepEqual(cloned, ['ix/alloc@1']);
    assert.deepEqual(pulled, [`ix/logline v0.1.4 ${digest(7)}\n`]);
    assert.deepEqual(args, ['--with', `ix/alloc=${path.join(folder, 'git', 'ix', 'alloc')}`, '--with', `ix/logline=${path.join(folder, 'pulled', 'ix', 'logline')}`]);
    assert.equal(hasC(path.join(folder, 'pulled', 'ix', 'logline')), true);
    // A main with no C yet (a port not landed) fails, saying what to do.
    const bare = async (repos, root) => { for (const {repo} of repos) fs.mkdirSync(path.join(root, ...repo.split('/'), 'rust'), {recursive: true}); };
    await assert.rejects(placeUses([{repo: 'ix/uniseg', from: 'main', sha: sha(3)}], {folder, clone: bare, pull}), /ix\/uniseg's main \(333333333333\) has no C yet.*--depends-on/s);
    // The world's outside list is read at its commit and named to Ammon by --outside.
    const {get} = forge({outsideBranch: sha(6), outside: 'pcre2 url https://artifacts.test/pcre2.tar.gz\n'});
    const withList = await placeUses([{repo: 'ix/alloc', from: 'main', sha: sha(1)}, {repo: 'ix/ix', from: 'outside', sha: sha(6)}], {folder, clone, pull, get, base});
    assert.deepEqual(withList, ['--outside', path.join(folder, 'outside.pin'), '--with', `ix/alloc=${path.join(folder, 'git', 'ix', 'alloc')}`]);
    assert.equal(fs.readFileSync(path.join(folder, 'outside.pin'), 'utf8'), 'pcre2 url https://artifacts.test/pcre2.tar.gz\n');
    await assert.rejects(placeUses([{repo: 'ix/ix', from: 'outside', sha: sha(7)}], {folder, clone, pull, get, base}), /ix\/ix at 777777777777 has no release\/outside.pin/);
    // The config folders the list names are written beside it, as in the root's release/ (ORD-199).
    const configured = 'mbedtls url https://artifacts.test/mbedtls.tar.gz\n# the world\'s config\nmbedtls config outside/mbedtls\n';
    const rootFiles = {'release/outside/mbedtls/world_config.h': '#undef MBEDTLS_SELF_TEST\n', 'release/outside/mbedtls/more/extra.h': '// extra\n',
      'release/outside/curl/curl_config.h': '// not named\n'};
    const configuredGet = forge({outsideBranch: sha(6), outside: configured, rootFiles}).get;
    fs.rmSync(folder, {recursive: true, force: true});
    assert.deepEqual(await placeUses([{repo: 'ix/ix', from: 'outside', sha: sha(6)}], {folder, clone, pull, get: configuredGet, base}), ['--outside', path.join(folder, 'outside.pin')]);
    assert.equal(fs.readFileSync(path.join(folder, 'outside', 'mbedtls', 'world_config.h'), 'utf8'), '#undef MBEDTLS_SELF_TEST\n');
    assert.equal(fs.readFileSync(path.join(folder, 'outside', 'mbedtls', 'more', 'extra.h'), 'utf8'), '// extra\n');
    assert.equal(fs.existsSync(path.join(folder, 'outside', 'curl')), false);
    const missing = forge({outsideBranch: sha(6), outside: 'mbedtls config outside/nothere\n', rootFiles}).get;
    await assert.rejects(placeUses([{repo: 'ix/ix', from: 'outside', sha: sha(6)}], {folder, clone, pull, get: missing, base}), /names the config folder outside\/nothere, which isn't a folder there/);
    const leaving = forge({outsideBranch: sha(6), outside: 'mbedtls config ../src\n', rootFiles}).get;
    await assert.rejects(placeUses([{repo: 'ix/ix', from: 'outside', sha: sha(6)}], {folder, clone, pull, get: leaving, base}), /config folder \.\.\/src leaves release\//);
  } finally { fs.rmSync(folder, {recursive: true, force: true}); }
});

// A world component that isn't the root releases against its uses (c/build.mjs, ORD-1171): the
// world's list and outside pins, resolved and placed as its pull request's check does, its
// change's companions included.
test("a non-root component's release takes its uses from the world's list, its mains and the outside pins", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'c-release-uses-'));
  try {
    const {get} = forge({
      list: `ix/logline v0.1.4 ${digest(7)}\n`,
      repos: {
        'ix/platform': {name: 'ix/platform', main: sha(1), uses: {[sha(1)]: 'ix/logline\n'}},
        'ix/logline': {name: 'ix/logline', main: sha(2), uses: {'v0.1.4': 'pcre2\n', [sha(9)]: 'pcre2\n'}},
      },
      outsideBranch: sha(6), outside: 'pcre2 url https://artifacts.test/pcre2.tar.gz\n',
    });
    const cloned = [], pulled = [];
    const clone = async (repos, root) => {
      for (const {repo, sha: at} of repos) {
        cloned.push(`${repo}@${at.slice(0, 1)}`);
        fs.mkdirSync(path.join(root, ...repo.split('/'), 'include'), {recursive: true});
      }
    };
    const pull = async (list, into) => {
      pulled.push(fs.readFileSync(list, 'utf8'));
      fs.mkdirSync(path.join(into, 'ix', 'logline', 'include'), {recursive: true});
    };
    const args = await releaseUses({repo: 'ix/source', text: 'ix/platform\n', token: 't', folder, pull, clone, get, base, log: () => {}});
    assert.deepEqual(cloned, ['ix/platform@1']);
    assert.deepEqual(pulled, [`ix/logline v0.1.4 ${digest(7)}\n`]);
    assert.deepEqual(args, ['--outside', path.join(folder, 'outside.pin'),
      '--with', `ix/logline=${path.join(folder, 'pulled', 'ix', 'logline')}`,
      '--with', `ix/platform=${path.join(folder, 'git', 'ix', 'platform')}`]);
    // A companion in its change is built in, at its head, not the listed version: the pull
    // request's build is what its landing delivers (ORD-1171: ix/source v0.1.19 and ix/netclient).
    cloned.length = 0;
    pulled.length = 0;
    const withCompanion = fs.mkdtempSync(path.join(os.tmpdir(), 'c-release-companion-'));
    try {
      const companions = [{repo: 'ix/logline', number: 32, sha: sha(9)}];
      const together = await releaseUses({repo: 'ix/source', text: 'ix/platform\n', companions, token: 't', folder: withCompanion, pull, clone, get, base, log: () => {}});
      assert.deepEqual(cloned.sort(), ['ix/logline@9', 'ix/platform@1']);
      assert.deepEqual(pulled, []);
      assert.ok(together.includes(`ix/logline=${path.join(withCompanion, 'git', 'ix', 'logline')}`));
    } finally { fs.rmSync(withCompanion, {recursive: true, force: true}); }
    // A uses file that names nothing places nothing.
    assert.deepEqual(await releaseUses({repo: 'ix/source', text: '# none yet\n', token: 't', folder, pull, clone, get, base}), []);
  } finally { fs.rmSync(folder, {recursive: true, force: true}); }
});

test("a header read from a component the uses file doesn't name fails; a named use never read is only said", () => {
  const components = [{name: 'ix/platform', key: 'k', uses: ['ix/alloc', 'ix/uniseg']}, {name: 'ix/alloc', key: 'a', uses: []}];
  assert.deepEqual(checkUses('ix/platform', ['ix/alloc', 'ix/logline'], components), {seen: true, unnamed: ['ix/uniseg'], unread: ['ix/logline']});
  assert.deepEqual(checkUses('ix/platform', ['ix/alloc', 'ix/uniseg'], components), {seen: true, unnamed: [], unread: []});
  assert.deepEqual(checkUses('ix/other', [], components), {seen: false, unnamed: [], unread: []});
});

test('a uses file and an outside.pin are inputs of the C tests', () => {
  for (const file of ['uses', 'outside.pin', 'src/a.c', 'include/x.h']) assert.equal(relevant([file], 'c.test'), true, file);
  assert.equal(relevant(['README.md'], 'c.test'), false);
});

test("the resolved uses are in c.test's fingerprint, so a pass isn't reused once a use moves", async () => {
  const suite = sha(5), entries = [];
  const at = uses => fingerprint('c.test', 'ubuntu-latest', {suites: ['c']}, suite, entries, 'ix/platform', [], uses);
  const none = await at([]), main = await at([{repo: 'ix/alloc', from: 'main', sha: sha(1)}]);
  assert.notEqual(main, none);
  assert.notEqual(await at([{repo: 'ix/alloc', from: 'main', sha: sha(2)}]), main);
  assert.notEqual(await at([{repo: 'ix/alloc', from: 'list', version: 'v0.1.0', digest: digest(1)}]), main);
  assert.equal(await at([{repo: 'ix/alloc', from: 'main', sha: sha(1)}]), main);
  // The world's outside list moving is a new fingerprint too.
  const listed = await at([{repo: 'ix/ix', from: 'outside', sha: sha(6)}]);
  assert.notEqual(listed, none);
  assert.notEqual(await at([{repo: 'ix/ix', from: 'outside', sha: sha(7)}]), listed);
});

test('the C suite resolves the uses in its scope job and builds each test job with them', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'c', 'ci.yml'), 'utf8')), scope = workflow.jobs.scope;
  assert.equal(scope['enable-openid-connect'], true);
  const read = scope.steps.findIndex(step => step.id === 'forgejo-read'), step = scope.steps.findIndex(step => step.id === 'scope');
  assert.ok(read >= 0 && read < step);
  assert.deepEqual(scope.steps[read], {id: 'forgejo-read', uses: './_ci/actions/forgejo-token', with: {access: 'read'}});
  assert.equal(scope.steps[step].env.READ_TOKEN, '${{ steps.forgejo-read.outputs.token }}');
  assert.equal(scope.steps[step].env.PR, '${{ github.event.pull_request.number }}');
  assert.equal(scope.outputs.uses, '${{ steps.scope.outputs.uses }}');
  assert.equal(scope.outputs.companions, '${{ steps.scope.outputs.companions }}');
  const tests = Object.values(workflow.jobs).flatMap(job => job.steps.filter(each => each.run === 'node _ci/suites/c/test.mjs'));
  assert.equal(tests.length, 3); // Linux, Windows, and Linux with the services (check-services)
  for (const each of tests) assert.deepEqual(each.env, {
    PRIVATE_GIT_TOKEN: '${{ steps.forgejo-read.outputs.token }}',
    COMPANIONS: '${{ github.event.plan.outputs.companions || needs.scope.outputs.companions }}',
    USES: '${{ github.event.plan.outputs.uses || needs.scope.outputs.uses }}',
  });
});

test('a world component carries a one-line prefix file; a repository outside the world needs none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c-prefix-'));
  try {
    assert.match(prefixProblem('ix/guitar-tabs', dir), /carries a one-line prefix file.*ix\/guitar-tabs has none/);
    assert.equal(prefixProblem('romaine-life/ammon', dir), null);
    fs.writeFileSync(path.join(dir, 'prefix'), 'gtabs_\n');
    assert.equal(prefixProblem('ix/guitar-tabs', dir), null);
    fs.writeFileSync(path.join(dir, 'prefix'), '');
    assert.equal(prefixProblem('ix/base', dir), null);
    fs.writeFileSync(path.join(dir, 'prefix'), 'a_\nb_\n');
    assert.match(prefixProblem('ix/base', dir), /one line.*has 2/);
    fs.rmSync(path.join(dir, 'prefix'));
    assert.equal(prefixProblem('ix/ix', dir), null);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
  assert.equal(relevant(['prefix'], 'c.test'), true);
});
// ORD-1116: ix/ix's pull requests (run 14140) failed prefix, "no test ran" and uses on every run.
test("a world's root is held to none of a component's rules: no prefix file, tests or uses file asked", () => {
  for (const repository of ['ix/ix', 'IX/ix']) assert.equal(worldRoot(repository), true, repository);
  for (const repository of ['ix/base', 'ix/ix-tools', 'romaine-life/romaine-life', 'romaine-life/anvil']) assert.equal(worldRoot(repository), false, repository);
  const built = {steps: [{step: 'compile', how: 'hit'}]}, tested = {steps: [{step: 'test', how: 'ran'}]};
  assert.equal(untested('ix/ix', built), false);
  assert.equal(untested('ix/base', built), true);
  assert.equal(untested('romaine-life/anvil', built), true);
  assert.equal(untested('ix/base', tested), false);
});
test('the house checks hold a world component (the ix organization) alone; C past the fence skips them', () => {
  for (const repository of ['ix/base', 'ix/guitar-tabs', 'IX/platform']) assert.equal(worldComponent(repository), true, repository);
  for (const repository of ['romaine-life/ammon', 'romaine-life/anvil', 'nelson/ix', 'six/base']) assert.equal(worldComponent(repository), false, repository);
});
test('a use named by a repository\'s old name is built under its new one, and said', async () => {
  const {get} = forge({repos: {'ix/alloc': {name: 'ix/base', main: sha(1)}, 'ix/base': {name: 'ix/base', main: sha(1)}}});
  const lines = [];
  const uses = await resolveUses({repo: 'ix/platform', text: 'ix/alloc\n', token: 't', get, base, log: line => lines.push(line)});
  assert.deepEqual(uses, [{repo: 'ix/base', from: 'main', sha: sha(1), named: 'ix/alloc'}]);
  assert.match(lines.join('\n'), /names ix\/alloc, which is now ix\/base; name it so/);
  assert.deepEqual(canonicalUses(['ix/alloc'], uses), ['ix/base']);
  assert.deepEqual(checkUses('ix/platform', canonicalUses(['ix/alloc'], uses), [{name: 'ix/platform', key: 'k', uses: ['ix/base']}]), {seen: true, unnamed: [], unread: []});
  // Named both ways, it is one use.
  assert.equal((await resolveUses({repo: 'ix/platform', text: 'ix/alloc\nix/base\n', token: 't', get, base, log: () => {}})).length, 1);
});
test('the config folders a list of pins names', () => {
  assert.deepEqual(outsideConfigs('# mbedtls config commented\nmbedtls url u\nmbedtls config outside/mbedtls\n  zlib config outside/zlib  \nmbedtls config outside/mbedtls\n'), ['outside/mbedtls', 'outside/zlib']);
  assert.deepEqual(outsideConfigs('pcre2 url u\n'), []);
});
