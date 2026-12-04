import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {testJobs} from '../inputs.mjs';
import {resolve} from '../topics.mjs';
import {compareGo, fetches, libraries, marker, owner, parseGroup, parseList, planGroup, prepare, renderWork, resultLine, results, selectPackages, testReport, vetFailures, workspaceDir, workspaceModules} from '../go/group.mjs';

const sha = n => String(n).repeat(40).slice(0, 40);
const group = (change = {}) => ({
  version: 1, repo: 'romaine-life/logline', sha: sha(1),
  libraries: [{module: 'forgejo.romaine.life/romaine-life/logline', dir: ''}],
  members: [
    {repo: 'romaine-life/strip-owner', sha: sha(2), topics: ['ci-go', 'ci-release', 'go-test-windows'], modules: [{path: 'forgejo.romaine.life/romaine-life/strip-owner', dir: ''}]},
    {repo: 'nelsong6/session-index', sha: sha(3), topics: ['ci-go', 'service-manticore'], modules: [{path: 'github.com/nelsong6/session-index', dir: ''}]},
  ],
  ...change,
});
const parsed = value => parseGroup(JSON.stringify(value));

test('a group is read whole: its version, repositories, commits, modules and folders', () => {
  assert.deepEqual(parsed(group()), group());
  const bad = [
    [{version: 4}, /version 4: this job reads versions 1, 2 and 3/],
    // Version 1's libraries are all the tested repository's: they name no repository or commit.
    [{libraries: [{repo: 'romaine-life/logline', sha: sha(1), module: 'forgejo.romaine.life/romaine-life/logline', dir: ''}]}, /libraries\[0\]: unknown field repo, sha/],
    [{sha: 'abc'}, /isn't a full commit id/],
    [{repo: 'logline'}, /isn't owner\/name/],
    [{libraries: []}, /library modules the change touches/],
    [{extra: true}, /unknown field extra/],
    [{libraries: [{module: 'forgejo.romaine.life/romaine-life/logline', dir: '../x'}]}, /isn't a repository-relative folder/],
    [{libraries: [{module: 'forgejo.romaine.life/romaine-life/logline', dir: 'x/'}]}, /isn't a clean folder path/],
    [{libraries: [{module: 'forgejo.romaine.life/romaine-life/logline'}]}, /needs dir/],
  ];
  for (const [change, error] of bad) assert.throws(() => parsed(group(change)), error, JSON.stringify(change));
  assert.throws(() => parseGroup('{'), /group isn't JSON/);
  const members = group().members;
  assert.throws(() => parsed(group({members: [...members, members[0]]})), /strip-owner is a member twice/);
  assert.throws(() => parsed(group({members: [{...members[0], modules: [{path: 'forgejo.romaine.life/romaine-life/logline', dir: 'x'}]}]})), /logline is in the group twice/);
  assert.throws(() => parsed(group({members: [{...members[0], modules: [{path: 'a.example/one', dir: ''}, {path: 'a.example/two', dir: ''}]}]})), /folder "" already holds a.example\/one/);
  assert.throws(() => parsed(group({members: [{...members[0], topics: ['Not A Topic']}]})), /topics must be a list of Forgejo topic names/);
  assert.throws(() => parsed(group({members: [{...members[0], modules: []}]})), /modules must list its modules/);
  // The library's own repository's other modules are tested at the library's commit.
  const own = {repo: 'romaine-life/logline', sha: sha(1), topics: ['ci-go'], modules: [{path: 'forgejo.romaine.life/romaine-life/logline/cmd', dir: 'cmd'}]};
  assert.equal(parsed(group({members: [own]})).members[0].sha, sha(1));
  assert.throws(() => parsed(group({members: [{...own, sha: sha(4)}]})), /tested at the library's commit/);
});

test("each member is tested where its own pull request's go suite tests it", () => {
  const member = (repo, topics) => ({repo, sha: sha(2), topics, modules: [{path: `example.com/${repo}`, dir: ''}]});
  const plan = planGroup(parsed(group({members: [
    member('o/linux', ['ci-go']),
    member('o/windows', ['ci-go', 'go-test-windows']),
    member('o/both', ['ci-go', 'go-test-linux', 'go-test-windows']),
    // check-services runs on Linux, whatever the platforms; Windows tests without the services.
    member('o/indexed', ['ci-go', 'go-test-windows', 'service-manticore']),
    member('o/mail', ['ci-go', 'service-greenmail', 'service-postgres']),
    member('o/raced', ['ci-go', 'go-race']),
    member('o/terraform-provider-thing', ['ci-go', 'ci-release', 'release-go', 'release-tofu-provider']),
    member('o/no-go', ['ci-release', 'release-go']),
  ]})));
  const where = Object.fromEntries(plan.members.map(m => [m.repo, [m.linux, m.windows, Object.keys(m.services).sort().join(','), m.race, m.tofuProvider, m.skip || '']]));
  assert.deepEqual(where, {
    'o/linux': [true, false, '', false, false, ''],
    'o/windows': [false, true, '', false, false, ''],
    'o/both': [true, true, '', false, false, ''],
    'o/indexed': [true, true, 'manticore', false, false, ''],
    'o/mail': [true, false, 'greenmail,postgres', false, false, ''],
    'o/raced': [true, false, '', true, false, ''],
    'o/terraform-provider-thing': [true, false, '', false, true, ''],
    'o/no-go': [false, false, '', false, false, 'not in the go suite (no ci-go topic)'],
  });
  assert.deepEqual(plan.linux.members, ['o/linux', 'o/both', 'o/indexed', 'o/mail', 'o/raced', 'o/terraform-provider-thing']);
  assert.deepEqual(plan.windows.members, ['o/windows', 'o/both', 'o/indexed']);
  assert.deepEqual(Object.keys(plan.linux.services).sort(), ['greenmail', 'manticore', 'postgres']);
  assert.match(plan.linux.services.manticore, /@sha256:[0-9a-f]{64}$/);
  assert.deepEqual(plan.windows.services, {});
  assert.equal(plan.linux.tofu, true);assert.equal(plan.windows.tofu, false);
});

test("the suite's test jobs: a platform's check-test, or check-services on Linux in its place", () => {
  assert.deepEqual(testJobs('go', {go: {platforms: ['ubuntu-latest', 'windows-latest']}}, () => true), {platforms: ['ubuntu-latest', 'windows-latest'], linux: true, windows: true, services: false});
  assert.deepEqual(testJobs('go', {go: {platforms: ['windows-latest']}, service: {manticore: 'image'}}, () => true), {platforms: ['windows-latest'], linux: false, windows: true, services: true});
  assert.deepEqual(testJobs('go', {service: {postgres: 'image'}}, variant => variant !== 'services'), {platforms: ['ubuntu-latest'], linux: false, windows: false, services: false});
});

test('the workspace holds the library modules from the checkout and each member from its clone', () => {
  const value = parsed(group({members: [...group().members, {repo: 'romaine-life/logline', sha: sha(1), topics: ['ci-go'], modules: [{path: 'forgejo.romaine.life/romaine-life/logline/cmd', dir: 'cmd'}]}]}));
  const plan = planGroup(value);
  const linux = workspaceModules(value, plan, 'linux', 'root').map(m => [m.path, m.dir.split(path.sep).join('/'), m.library]);
  assert.deepEqual(linux, [
    ['forgejo.romaine.life/romaine-life/logline', 'root', true],
    ['github.com/nelsong6/session-index', 'root/_group/nelsong6/session-index', false],
    ['forgejo.romaine.life/romaine-life/logline/cmd', 'root/cmd', false],
  ]);
  assert.deepEqual(workspaceModules(value, plan, 'windows', 'root').map(m => m.path), ['forgejo.romaine.life/romaine-life/logline', 'forgejo.romaine.life/romaine-life/strip-owner']);
});

// Version 2 (MQ-10): a pull request tested as if those ahead of it in its line had landed, so its
// libraries come from several repositories, each at its own commit.
const LOGLINE = 'forgejo.romaine.life/romaine-life/logline', FZT = 'forgejo.romaine.life/romaine-life/fzt', PR = 'forgejo.romaine.life/romaine-life/pr';
const group2 = (change = {}) => ({
  version: 2, repo: 'romaine-life/logline', sha: sha(1),
  libraries: [
    {repo: 'romaine-life/logline', sha: sha(1), module: LOGLINE, dir: ''},
    {repo: 'romaine-life/fzt', sha: sha(5), module: FZT, dir: ''},
    {repo: 'romaine-life/fzt', sha: sha(5), module: `${FZT}/engine`, dir: 'engine'},
    {repo: 'romaine-life/pr', sha: sha(6), module: PR, dir: ''},
  ],
  members: [
    ...group().members,
    // A member in a library's repository: at that library's commit, from the same clone.
    {repo: 'romaine-life/fzt', sha: sha(5), topics: ['ci-go'], modules: [{path: `${FZT}/cmd`, dir: 'cmd'}]},
  ],
  ...change,
});
// An app's pull request behind library changes: its repository holds no library, and is a member at its head.
const app = (change = {}) => group2({repo: 'romaine-life/strip-owner', sha: sha(2), libraries: group2().libraries.slice(1), ...change});

test('a version 2 group: each library at its repository and commit, one commit per repository', () => {
  assert.deepEqual(parsed(group2()), group2());
  assert.deepEqual(parsed(app()), app());
  const libs = group2().libraries, members = group2().members;
  const bad = [
    // The tested pull request's own libraries are at its head.
    [{libraries: [{...libs[0], sha: sha(4)}, ...libs.slice(1)]}, /libraries\[0\]: romaine-life\/logline is the tested pull request's repository: its modules are tested at its commit 1{40}, not 4{40}/],
    // One repository is one checkout, at one commit.
    [{libraries: [...libs.slice(0, 2), {...libs[2], sha: sha(7)}, libs[3]]}, /libraries\[2\]: romaine-life\/fzt is libraries\[1\]'s repository: its modules are all tested at that library's commit 5{40}, not 7{40}/],
    [{libraries: [...libs, {...libs[1]}]}, /module forgejo.romaine.life\/romaine-life\/fzt is in the group twice \(libraries\[1\] and libraries\[4\]\)/],
    [{libraries: [...libs, {repo: 'romaine-life/other', sha: sha(8), module: LOGLINE, dir: 'x'}]}, /module forgejo.romaine.life\/romaine-life\/logline is in the group twice/],
    [{libraries: [...libs, {repo: 'romaine-life/pr', sha: sha(6), module: 'example.com/pr2', dir: ''}]}, /libraries\[4\]: romaine-life\/pr folder "" already holds forgejo.romaine.life\/romaine-life\/pr/],
    [{libraries: [{module: LOGLINE, dir: ''}]}, /libraries\[0\] needs repo, sha/],
    [{libraries: [{...libs[0], repo: 'logline'}]}, /libraries\[0\]: repo "logline" isn't owner\/name/],
    [{libraries: [{...libs[0], sha: 'abc'}]}, /libraries\[0\]: sha "abc" isn't a full commit id/],
    // A member in a library's repository is at that library's commit; in the tested repository, at its head.
    [{members: [...members.slice(0, 2), {...members[2], sha: sha(7)}]}, /romaine-life\/fzt is libraries\[1\]'s repository: its modules are all tested at that library's commit 5{40}, not 7{40}/],
    [{members: [...members, {repo: 'romaine-life/logline', sha: sha(4), topics: ['ci-go'], modules: [{path: `${LOGLINE}/cmd`, dir: 'cmd'}]}]}, /romaine-life\/logline is the tested pull request's repository: its modules are tested at its commit 1{40}, not 4{40}/],
    [{members: [...members.slice(0, 2), {...members[2], modules: [{path: `${FZT}/engine`, dir: 'engine2'}]}]}, /module forgejo.romaine.life\/romaine-life\/fzt\/engine is in the group twice \(libraries\[2\] and romaine-life\/fzt modules\[0\]\)/],
  ];
  for (const [change, error] of bad) assert.throws(() => parsed(group2(change)), error, JSON.stringify(change));
  // An app's pull request: its repository is a member at its head, or its change isn't tested.
  assert.throws(() => parsed(app({members: members.slice(1)})), /romaine-life\/strip-owner, the tested pull request's repository, holds no library and is no member/);
  assert.throws(() => parsed(app({members: [{...members[0], sha: sha(9)}, ...members.slice(1)]})), /romaine-life\/strip-owner is the tested pull request's repository: its modules are tested at its commit 2{40}, not 9{40}/);
  // Version 1's libraries read as the tested repository's, at its head.
  assert.deepEqual(libraries(parsed(group())), [{repo: 'romaine-life/logline', sha: sha(1), module: LOGLINE, dir: ''}]);
  assert.deepEqual(libraries(parsed(group2())), libs);
});

test("a version 2 workspace: the libraries from their repositories' clones beside the job checkout, each repository fetched once", () => {
  const value = parsed(group2()), plan = planGroup(value);
  const layout = (group, platform) => workspaceModules(group, planGroup(group), platform, 'root').map(m => [m.path, m.dir.split(path.sep).join('/'), m.repo, m.library]);
  assert.deepEqual(layout(value, 'linux'), [
    [LOGLINE, 'root', 'romaine-life/logline', true],
    [FZT, 'root/_group/romaine-life/fzt', 'romaine-life/fzt', true],
    [`${FZT}/engine`, 'root/_group/romaine-life/fzt/engine', 'romaine-life/fzt', true],
    [PR, 'root/_group/romaine-life/pr', 'romaine-life/pr', true],
    ['github.com/nelsong6/session-index', 'root/_group/nelsong6/session-index', 'nelsong6/session-index', false],
    [`${FZT}/cmd`, 'root/_group/romaine-life/fzt/cmd', 'romaine-life/fzt', false],
  ]);
  assert.deepEqual(fetches(value, plan, 'linux'), [{repo: 'romaine-life/fzt', sha: sha(5)}, {repo: 'romaine-life/pr', sha: sha(6)}, {repo: 'nelsong6/session-index', sha: sha(3)}]);
  assert.deepEqual(fetches(value, plan, 'windows'), [{repo: 'romaine-life/fzt', sha: sha(5)}, {repo: 'romaine-life/pr', sha: sha(6)}, {repo: 'romaine-life/strip-owner', sha: sha(2)}]);
  // An app's pull request: its own repository is the job's checkout, every library fetched.
  const ahead = parsed(app());
  assert.deepEqual(layout(ahead, 'windows').map(([module, dir]) => [module, dir]), [
    [FZT, 'root/_group/romaine-life/fzt'], [`${FZT}/engine`, 'root/_group/romaine-life/fzt/engine'], [PR, 'root/_group/romaine-life/pr'],
    ['forgejo.romaine.life/romaine-life/strip-owner', 'root'],
  ]);
  assert.deepEqual(fetches(ahead, planGroup(ahead), 'windows').map(entry => entry.repo), ['romaine-life/fzt', 'romaine-life/pr']);
  // Version 1 fetches its members alone, as before.
  const v1 = parsed(group());
  assert.deepEqual(fetches(v1, planGroup(v1), 'linux'), [{repo: 'nelsong6/session-index', sha: sha(3)}]);
});

test('prepare fetches each repository once, at its commit, and writes the go.work over every module', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'go-group-v2-'));
  try {
    const mod = (module, go) => `module ${module}\n\ngo ${go}\n`;
    const remote = (name, files) => {
      const dir = path.join(tmp, 'remote', name), git = (...args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8'}).trim();
      for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true}); fs.writeFileSync(path.join(dir, file), text); }
      git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
      return git('rev-parse', 'HEAD');
    };
    const fzt = remote('fzt', {'go.mod': mod(FZT, '1.26.1'), 'engine/go.mod': mod(`${FZT}/engine`, '1.25.0'), 'cmd/go.mod': mod(`${FZT}/cmd`, '1.25.0')});
    const pr = remote('pr', {'go.mod': mod(PR, '1.24.2')});
    const index = remote('session-index', {'go.mod': mod('github.com/nelsong6/session-index', '1.25.0')});
    // The job's checkout: logline, the tested pull request's repository.
    const root = path.join(tmp, 'checkout');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'go.mod'), mod(LOGLINE, '1.25.0'));
    const at = {'romaine-life/fzt': fzt, 'romaine-life/pr': pr};
    const value = parsed(group2({
      libraries: group2().libraries.map(library => ({...library, sha: at[library.repo] || library.sha})),
      members: [{...group2().members[1], sha: index}, {...group2().members[2], sha: fzt}],
    }));
    const fetched = [];
    const url = repo => { fetched.push(repo); return pathToFileURL(path.join(tmp, 'remote', repo.split('/')[1])).href; };
    await prepare(value, planGroup(value), 'linux', {root, url});
    assert.deepEqual(fetched.sort(), ['nelsong6/session-index', 'romaine-life/fzt', 'romaine-life/pr']);
    const head = dir => execFileSync('git', ['-C', path.join(root, workspaceDir, ...dir.split('/')), 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
    assert.deepEqual([head('romaine-life/fzt'), head('romaine-life/pr'), head('nelsong6/session-index')], [fzt, pr, index]);
    assert.equal(fs.readFileSync(path.join(root, workspaceDir, 'go.work'), 'utf8'),
      'go 1.26.1\n\nuse (\n\t..\n\t./romaine-life/fzt\n\t./romaine-life/fzt/engine\n\t./romaine-life/pr\n\t./nelsong6/session-index\n\t./romaine-life/fzt/cmd\n)\n');
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test("go.work uses every module, at the newest go line any asks for, with the newest toolchain when it's newer", () => {
  assert.ok(compareGo('1.26rc1', '1.26.0') < 0);assert.ok(compareGo('1.9.0', '1.10.0') < 0);assert.equal(compareGo('1.26.4', '1.26.4'), 0);
  const mod = (go, toolchain) => `module m\n\ngo ${go}\n${toolchain ? `toolchain go${toolchain}\n` : ''}`;
  assert.equal(renderWork([{dir: '..', goMod: mod('1.25.0')}, {dir: path.join('romaine-life', 'strip-owner'), goMod: mod('1.26.1', '1.26.4')}, {dir: path.join('..', 'cmd'), goMod: mod('1.24.2')}]),
    'go 1.26.1\ntoolchain go1.26.4\n\nuse (\n\t..\n\t./romaine-life/strip-owner\n\t../cmd\n)\n');
  assert.equal(renderWork([{dir: '..', goMod: mod('1.26.4')}, {dir: 'o/r', goMod: mod('1.26.1', '1.26.1')}]), 'go 1.26.4\n\nuse (\n\t..\n\t./o/r\n)\n');
  assert.throws(() => renderWork([{dir: '..', goMod: 'module m\n'}]), /names a go version/);
});

const modules = [
  {path: 'example.com/lib', repo: 'o/lib', library: true},
  {path: 'example.com/lib/tools', repo: 'o/lib', library: false},
  {path: 'example.com/a', repo: 'o/a', library: false},
];
test('a package belongs to the longest module path it falls under', () => {
  assert.equal(owner('example.com/lib/tools/cmd', modules).path, 'example.com/lib/tools');
  assert.equal(owner('example.com/lib/p', modules).path, 'example.com/lib');
  assert.equal(owner('example.com/library', modules), undefined);
});

test('the tested packages are the members\' that build or test against a library package', () => {
  const entries = [
    {ImportPath: 'example.com/a/x', Deps: ['example.com/lib/p', 'fmt']},
    {ImportPath: 'example.com/a/y', Deps: ['fmt']},
    // Only its tests import the library.
    {ImportPath: 'example.com/a/y [example.com/a/y.test]', ForTest: 'example.com/a/y', Deps: ['fmt']},
    {ImportPath: 'example.com/a/y_test [example.com/a/y.test]', ForTest: 'example.com/a/y', Deps: ['example.com/lib']},
    // The generated test main alone names nothing.
    {ImportPath: 'example.com/a/z', Deps: ['fmt']},
    {ImportPath: 'example.com/a/z.test', Deps: ['example.com/lib']},
    // No Go files on this platform: not built here.
    {ImportPath: 'example.com/a/win', Error: {Err: 'build constraints exclude all Go files in /w/a/win'}},
    {ImportPath: 'example.com/a/win_test [example.com/a/win.test]', ForTest: 'example.com/a/win', Deps: ['example.com/lib']},
    // An import of a library package the change removed: tested, so it fails.
    {ImportPath: 'example.com/a/broken', Error: {Err: 'no required module provides package example.com/lib/gone'}, Deps: []},
    {ImportPath: 'example.com/a/deep', Deps: [], DepsErrors: [{Err: 'cannot find package example.com/lib/gone'}]},
    // A module nested in the library's folder isn't the library.
    {ImportPath: 'example.com/lib/tools/cmd', Deps: ['example.com/lib/tools/internal']},
    {ImportPath: 'example.com/lib/tools/use', Deps: ['example.com/lib/p [example.com/lib/tools/use.test]']},
    {ImportPath: 'example.com/lib/p', Deps: []},
    {ImportPath: 'other.example/x', Deps: ['example.com/lib']},
  ];
  assert.deepEqual(Object.fromEntries(selectPackages(entries, modules)), {
    'o/a': ['example.com/a/broken', 'example.com/a/deep', 'example.com/a/x', 'example.com/a/y'],
    'o/lib': ['example.com/lib/tools/use'],
  });
  assert.deepEqual(selectPackages([{ImportPath: 'example.com/a/y', Deps: ['fmt']}], modules).size, 0);
});

test("a version 2 group's tested packages: the members' that build a package of any library, from any repository", () => {
  const value = parsed(group2()), plan = planGroup(value), workspace = workspaceModules(value, plan, 'linux');
  const entries = [
    {ImportPath: 'github.com/nelsong6/session-index/search', Deps: [`${FZT}/engine/match`]},
    {ImportPath: 'github.com/nelsong6/session-index/store', Deps: [PR, 'fmt']},
    {ImportPath: 'github.com/nelsong6/session-index/plain', Deps: ['fmt']},
    {ImportPath: 'github.com/nelsong6/session-index/old', Error: {Err: `no required module provides package ${LOGLINE}/gone`}, Deps: []},
    // A member module in a library's repository.
    {ImportPath: `${FZT}/cmd/fzt`, Deps: [FZT]},
    {ImportPath: `${FZT}/cmd/version`, Deps: ['fmt']},
    // The libraries' own packages aren't members'.
    {ImportPath: `${FZT}/engine/match`, Deps: [LOGLINE]},
  ];
  const selected = selectPackages(entries, workspace);
  assert.deepEqual(Object.fromEntries(selected), {
    'nelsong6/session-index': ['github.com/nelsong6/session-index/old', 'github.com/nelsong6/session-index/search', 'github.com/nelsong6/session-index/store'],
    'romaine-life/fzt': [`${FZT}/cmd/fzt`],
  });
  const linux = results(plan, 'linux', selected, new Map([['romaine-life/fzt', [`${FZT}/cmd/fzt`]]]));
  assert.deepEqual(linux, {
    'romaine-life/strip-owner': {result: 'skip', failed: []},
    'nelsong6/session-index': {result: 'pass', failed: []},
    'romaine-life/fzt': {result: 'fail', failed: [`${FZT}/cmd/fzt`]},
  });
});

test("go list -json's stream reads as its objects", () => {
  const text = '{\n\t"ImportPath": "example.com/a/x",\n\t"Deps": [\n\t\t"fmt"\n\t]\n}\n{\n\t"ImportPath": "example.com/a/y",\n\t"Error": {\n\t\t"Err": "x"\n\t}\n}\n';
  assert.deepEqual(parseList(text), [{ImportPath: 'example.com/a/x', Deps: ['fmt']}, {ImportPath: 'example.com/a/y', Error: {Err: 'x'}}]);
  assert.deepEqual(parseList(text.replace(/\n/g, '\r\n')), parseList(text));
  assert.deepEqual(parseList(''), []);
});

test("go vet's failing packages are the ones it heads findings with", () => {
  assert.deepEqual(vetFailures('# example.com/a/y [example.com/a/y.test]\ny_test.go:3:2: unreachable code\n# example.com/a/x\nx.go:1:1: bad\n'), ['example.com/a/x', 'example.com/a/y']);
  // A type error, as go 1.26's vet reports one.
  assert.deepEqual(vetFailures('# example.com/a/z\n# [example.com/a/z]\nvet.exe: z.go:131:17: undefined: lib.Gone\n'), ['example.com/a/z']);
  assert.deepEqual(vetFailures(''), []);
});

test("go test -json's events give each package's result line, a failure's output, and the failures", () => {
  const printed = [], report = testReport(line => printed.push(line));
  const events = [
    {Action: 'start', Package: 'example.com/a/x'},
    {Action: 'output', Package: 'example.com/a/x', Test: 'TestX', Output: '=== RUN   TestX\n'},
    {Action: 'output', Package: 'example.com/a/x', Output: 'ok  \texample.com/a/x\t(cached)\n'},
    {Action: 'pass', Package: 'example.com/a/x'},
    {Action: 'output', Package: 'example.com/a/y', Test: 'TestY', Output: '    y_test.go:9: want 2, got 3\n'},
    {Action: 'fail', Package: 'example.com/a/y', Test: 'TestY'},
    {Action: 'output', Package: 'example.com/a/y', Output: 'FAIL\texample.com/a/y\t0.2s\n'},
    {Action: 'fail', Package: 'example.com/a/y'},
    {ImportPath: 'example.com/a/b [example.com/a/b.test]', Action: 'build-output', Output: 'b.go:4:2: undefined: lib.Gone\n'},
    {ImportPath: 'example.com/a/b [example.com/a/b.test]', Action: 'build-fail'},
    {Action: 'output', Package: 'example.com/a/b', Output: 'FAIL\texample.com/a/b [build failed]\n'},
    {Action: 'fail', Package: 'example.com/a/b', FailedBuild: 'example.com/a/b [example.com/a/b.test]'},
    {Action: 'output', Package: 'example.com/a/n', Output: '?   \texample.com/a/n\t[no test files]\n'},
    {Action: 'skip', Package: 'example.com/a/n'},
  ];
  for (const event of events) report.add(event);
  const all = ['example.com/a/x', 'example.com/a/y', 'example.com/a/b', 'example.com/a/n', 'example.com/a/never'];
  assert.deepEqual(report.failed(all, 1), ['example.com/a/b', 'example.com/a/never', 'example.com/a/y']);
  assert.deepEqual(report.failed(all.slice(0, 4), 1), ['example.com/a/b', 'example.com/a/y']);
  const text = printed.join('');
  assert.match(text, /^ok  \texample\.com\/a\/x\t\(cached\)$/m);
  assert.match(text, /--- output of example.com\/a\/y\n {4}y_test.go:9: want 2, got 3\nFAIL\texample.com\/a\/y\t0.2s\n--- end of example.com\/a\/y/);
  assert.match(text, /--- output of example.com\/a\/b\nb.go:4:2: undefined: lib.Gone\n/);
  assert.doesNotMatch(text, /=== RUN/);
});

test('the result line gives every member pass, fail with its failed packages, or skip', () => {
  const plan = planGroup(parsed(group()));
  const selected = new Map([['nelsong6/session-index', ['github.com/nelsong6/session-index/search', 'github.com/nelsong6/session-index/store']]]);
  const linux = results(plan, 'linux', selected, new Map([['nelsong6/session-index', ['github.com/nelsong6/session-index/store']]]));
  assert.equal(resultLine('linux', linux), `${marker} {"platform":"linux","members":{"romaine-life/strip-owner":{"result":"skip","failed":[]},"nelsong6/session-index":{"result":"fail","failed":["github.com/nelsong6/session-index/store"]}}}`);
  assert.deepEqual(results(plan, 'linux', selected, new Map())['nelsong6/session-index'], {result: 'pass', failed: []});
  // Tested on Windows, but nothing it builds there imports the change.
  assert.deepEqual(results(plan, 'windows', selected, new Map())['romaine-life/strip-owner'], {result: 'skip', failed: []});
});

// anvil dispatches go/group.yml and reads its jobs by these names (MQ-5).
test('the group workflow is a dispatch with pr and group, planned once and tested on each platform', () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'go/group.yml'), 'utf8'));
  const ci = YAML.parse(fs.readFileSync(path.join(suites, 'go/ci.yml'), 'utf8'));
  assert.equal(workflow.name, 'Suite go group');
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['pr', 'group']);
  assert.deepEqual(workflow.concurrency, {group: 'suite-go-group-${{ github.repository }}-${{ inputs.pr }}', 'cancel-in-progress': true});
  assert.deepEqual(Object.keys(workflow.jobs), ['plan', 'test-linux', 'test-windows']);
  assert.equal(workflow.env.GOMAXPROCS, ci.env.GOMAXPROCS);
  for (const platform of ['linux', 'windows']) {
    const job = workflow.jobs[`test-${platform}`], own = ci.jobs[`check-test-${platform}`];
    assert.equal(job['runs-on'], own['runs-on']);
    assert.deepEqual(job.defaults, own.defaults);
    assert.equal(job.needs, 'plan');
    // A platform with no member still reports its job, skipped.
    assert.equal(job.if, `needs.plan.outputs.test-${platform} == 'true'`);
    assert.equal(workflow.jobs.plan.outputs[`test-${platform}`], `\${{ steps.plan.outputs.test-${platform} }}`);
    const runs = job.steps.map(step => step.run || step.uses);
    // The library's commit, the suites' own setup and caches, then the members and the go.work setup-go reads.
    assert.equal(job.steps[0].with.ref, '${{ needs.plan.outputs.sha }}');
    for (const uses of ['./_ci/actions/suite', './_ci/actions/home-cache']) assert.ok(runs.includes(uses), uses);
    assert.ok(runs.indexOf(`node _ci/suites/go/group.mjs prepare ${platform}`) < runs.indexOf('./_ci/actions/setup-go'));
    assert.equal(job.steps.find(step => step.uses === './_ci/actions/setup-go').with['go-version-file'], '_group/go.work');
    assert.ok(runs.indexOf('./_ci/actions/setup-go') < runs.indexOf(`node _ci/suites/go/group.mjs test ${platform}`));
    assert.equal(job.steps.find(step => step.run === `node _ci/suites/go/group.mjs test ${platform}`).env.GROUP, '${{ inputs.group }}');
  }
  // Services start as check-services starts them, on Linux, and go however the job ends.
  const linux = workflow.jobs['test-linux'].steps;
  assert.equal(linux.find(step => step.run === 'node _ci/suites/go/group.mjs services').if, "needs.plan.outputs.services == 'true'");
  assert.deepEqual(linux.at(-1), {name: 'Remove job services', if: 'always()', run: 'node _ci/suites/services.mjs stop'});
  assert.equal(workflow.jobs['test-windows'].steps.some(step => /services/.test(step.run || '')), false);
});

// go-cargo: Go code whose tests run cargo (merge-queue's Cargo bumps) is tested with the pinned
// Rust toolchain, in its own pull request's test jobs and in a group test that holds it; a group
// without such a member sets none up.
test('a go-cargo member gets the Rust toolchain in its test jobs, and in a group test that holds it', () => {
  assert.deepEqual(resolve({suites: ['go']}, ['go-cargo']), {suites: ['go'], go: {cargo: true}, topics: ['go-cargo']});
  const member = (repo, topics) => ({repo, sha: 'b'.repeat(40), topics, modules: [{path: `x/${repo}`, dir: ''}]});
  const plan = planGroup({version: 2, repo: 'o/lib', sha: 'a'.repeat(40), libraries: [], members: [member('o/carged', ['ci-go', 'go-cargo']), member('o/plain', ['ci-go', 'go-test-windows'])]});
  assert.deepEqual(plan.members.map(m => [m.repo, m.cargo]), [['o/carged', true], ['o/plain', false]]);
  assert.equal(plan.linux.cargo, true);assert.equal(plan.windows.cargo, false);
  const steps = (file, job) => YAML.parse(fs.readFileSync(path.join(suites, file), 'utf8')).jobs[job].steps;
  const rust = (file, job) => steps(file, job).find(step => step.uses === './_ci/actions/rust-toolchain');
  for (const job of ['check-test-linux', 'check-test-windows', 'check-services']) {
    assert.match(rust('go/ci.yml', job)?.if || '', /outputs\.cargo == 'true'/, `go/ci.yml ${job}`);
    assert.ok(rust('go/ci.yml', 'scope') === undefined);
  }
  assert.equal(rust('go/group.yml', 'test-linux')?.if, "needs.plan.outputs.cargo-linux == 'true'");
  assert.equal(rust('go/group.yml', 'test-windows')?.if, "needs.plan.outputs.cargo-windows == 'true'");
  const scope = YAML.parse(fs.readFileSync(path.join(suites, 'go/ci.yml'), 'utf8')).jobs.scope.outputs;
  assert.equal(scope.cargo, '${{ steps.scope.outputs.cargo }}');
});
