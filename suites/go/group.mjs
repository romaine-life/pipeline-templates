// The go suite's group job (go/group.yml; MQ-5, RLMQ-6): a Go library's change tested with
// everything downstream of it before it lands. anvil (merge-queue) reads the group from the
// module graph and dispatches the job on the tested pull request's head branch with it: a library
// pull request's, or, in a line (MQ-10), any pull request tested as if the library changes ahead
// of it had landed. One Go workspace holds the changed library modules and every member module
// tested on the platform; go vet and go test run over the member packages that build any package
// of a library module, and Go's test cache decides which tests run again. Each member is tested
// where its own pull request would test it (inputs.mjs testJobs), its test services started on
// Linux (services.mjs).
//
// group.mjs plan               validate the group; which platforms test which members (job outputs)
// group.mjs prepare <platform> fetch the libraries' and members' repositories at their commits and
//                              write the workspace's go.work
// group.mjs services           start the Linux members' test services
// group.mjs test <platform>    vet and test, then print the ANVIL_GROUP_V1 line
import fs from 'node:fs';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {childEnvironment, output, safePath, suiteCommit} from '../lib.mjs';
import {config} from '../config.mjs';
import {testJobs} from '../inputs.mjs';
import {validTopic} from '../topics.mjs';
import {startServices} from '../services.mjs';
import {tofuVersion} from '../conventions.mjs';
import {goEnvironment, tofuAcceptance} from './environment.mjs';
import {parseGoMod} from './modules.mjs';

export const platforms = ['linux', 'windows'];
// The folder, inside the job's checkout, holding the other repositories' clones and the go.work.
export const workspaceDir = '_group';
export const marker = 'ANVIL_GROUP_V1';

const repoName = /^[\w.-]+\/[\w.-]+$/;
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const modulePath = /^[A-Za-z0-9][-A-Za-z0-9._~/]*[A-Za-z0-9_~]$/;

function fields(value, names, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} must be an object`);
  const unknown = Object.keys(value).filter(key => !names.includes(key));
  if (unknown.length) throw new Error(`${where}: unknown field ${unknown.join(', ')}`);
  const missing = names.filter(key => !(key in value));
  if (missing.length) throw new Error(`${where} needs ${missing.join(', ')}`);
}
// A go.mod's folder within its repository: "" for the root, else a repository-relative path.
function folder(value, where) {
  if (value === '') return value;
  try { safePath(value); } catch { throw new Error(`${where}: dir ${JSON.stringify(value)} isn't a repository-relative folder ("" for the root)`); }
  if (value.endsWith('/') || value.split('/').some(part => part === '.' || part === '')) throw new Error(`${where}: dir ${JSON.stringify(value)} isn't a clean folder path`);
  return value;
}

// The group anvil dispatches, checked whole: the tested pull request's repository and head (the
// job's checkout), the library modules changed, and each member repository at the commit tested,
// with its topics and its modules in the group. One repository is one checkout, so every entry
// naming a repository names one commit for it.
//
// Version 1: {"version":1,"repo","sha","libraries":[{"module","dir"}],"members":[...]}: the
// tested pull request is a library's, and every library module is in its repository, at sha.
// Version 1 goes once merge-queue sends version 2 (it lands with merge-queue's stage 5, MQ-10).
//
// Version 2: {"version":2,"repo","sha","libraries":[{"repo","sha","module","dir"}],"members":[...]}:
// each library module carries its own repository and commit (the library changes of the pull
// requests ahead in a line, MQ-10), a library in repo at sha. The tested pull request's
// repository needn't hold a library (an app's pull request behind a library change): then it is a
// member, at sha. Either way it is a library's or a member's repository, or its change isn't tested.
//
// Members, in both: {"repo","sha","topics","modules":[{"path","dir"}]}, one entry per repository;
// a member in repo is at sha, and a member in a library's repository at that library's commit.
//
// Version 3 is version 2 with each library and member entry's kind, `go` or `cargo` (ATT-55): a
// Go entry is as in version 2; a Cargo entry's module (a library's) or path (a member's) is its
// node, `<host>/<owner>/<repo>#<package>`, and its dir the crate's folder, and a member's Cargo
// entry also names root, the folder of the Cargo workspace that holds it, where cargo runs
// (rust/group.mjs). The Go jobs read the Go entries alone.
//
// A version 3 group may also name images: [{"repo","sha","tag","topics"}], the cluster images a
// world batch builds once, in the batch, for the members it lands (cluster-service/world-image.mjs,
// PIPT-110): each a library's repository at that library's commit, the tag the batch gives it, and
// its topics, which say how its image is built.
//
// And release: {"repo","sha","tag"}, a world batch's root at the commit the batch lands and the
// tag that commit takes: the batch's run builds the root's release there once, and the root's
// release publishes that build (release/world-release.mjs, PIPT-114).
export const versions = [1, 2, 3];
export const kinds = ['go', 'cargo'];
// An entry's kind: version 1's and 2's are all Go.
export const kindOf = entry => entry.kind ?? 'go';
// A Cargo node: the repository's host and path, then the package's name.
export const cargoNode = /^([A-Za-z0-9][-A-Za-z0-9._~/]*[A-Za-z0-9_~])#([A-Za-z0-9_-]+)$/;
export function parseGroup(text) {
  let group;
  try { group = JSON.parse(text); } catch (error) { throw new Error(`group isn't JSON: ${error.message}`); }
  fields(group, ['version', 'repo', 'sha', 'libraries', 'members', ...['images', 'release', 'launcher'].filter(key => group && typeof group === 'object' && key in group)], 'group');
  // A world batch's launcher (PIPT-125): the repository holding the world's executable and all its
  // build reads, at the commit the batch builds; the root holds only Cargo.lock (world-launcher.mjs).
  if ('launcher' in group) {
    fields(group.launcher, ['repo', 'sha'], 'group launcher');
    if (typeof group.launcher.repo !== 'string' || !repoName.test(group.launcher.repo)) throw new Error(`group launcher repo ${JSON.stringify(group.launcher.repo)} isn't owner/name`);
    if (typeof group.launcher.sha !== 'string' || !commit.test(group.launcher.sha)) throw new Error(`group launcher sha ${JSON.stringify(group.launcher.sha)} isn't a full commit id`);
  }
  if (!versions.includes(group.version)) throw new Error(`group version ${JSON.stringify(group.version)}: this job reads versions ${versions.slice(0, -1).join(', ')} and ${versions.at(-1)}`);
  if (typeof group.repo !== 'string' || !repoName.test(group.repo)) throw new Error(`group repo ${JSON.stringify(group.repo)} isn't owner/name`);
  if (typeof group.sha !== 'string' || !commit.test(group.sha)) throw new Error(`group sha ${JSON.stringify(group.sha)} isn't a full commit id`);
  const v2 = group.version >= 2, v3 = group.version === 3;
  // Each repository's one commit, and why it is pinned there.
  const commits = new Map([[group.repo, {sha: group.sha, why: v2 ? "the tested pull request's repository: its modules are tested at its commit" : "the library's repository: its modules are tested at the library's commit"}]]);
  const modules = new Map(), places = new Map();
  const claim = (repo, module, dir, where, kind = 'go') => {
    if (kind === 'go' && (typeof module !== 'string' || !modulePath.test(module))) throw new Error(`${where}: ${JSON.stringify(module)} isn't a module path`);
    if (kind === 'cargo' && (typeof module !== 'string' || !cargoNode.test(module))) throw new Error(`${where}: ${JSON.stringify(module)} isn't a Cargo node (<host>/<owner>/<repo>#<package>)`);
    if (modules.has(module)) throw new Error(`module ${module} is in the group twice (${modules.get(module)} and ${where})`);
    // A go.mod and a Cargo.toml may share a folder; two of one kind can't.
    const place = `${kind} ${repo}/${folder(dir, where)}`;
    if (places.has(place)) throw new Error(`${where}: ${repo} folder "${dir}" already holds ${places.get(place)}`);
    modules.set(module, where);
    places.set(place, module);
  };
  const kind = (entry, where) => {
    if (!kinds.includes(entry.kind)) throw new Error(`${where}: kind ${JSON.stringify(entry.kind)} isn't ${kinds.join(' or ')}`);
    return entry.kind;
  };
  if (!Array.isArray(group.libraries) || !group.libraries.length) throw new Error('group libraries must list the library modules the change touches');
  group.libraries.forEach((library, i) => {
    const where = `libraries[${i}]`;
    if (!v2) {
      fields(library, ['module', 'dir'], where);
      return claim(group.repo, library.module, library.dir, where);
    }
    fields(library, ['repo', 'sha', 'module', 'dir', ...(v3 ? ['kind'] : [])], where);
    if (v3) kind(library, where);
    if (typeof library.repo !== 'string' || !repoName.test(library.repo)) throw new Error(`${where}: repo ${JSON.stringify(library.repo)} isn't owner/name`);
    if (typeof library.sha !== 'string' || !commit.test(library.sha)) throw new Error(`${where}: sha ${JSON.stringify(library.sha)} isn't a full commit id`);
    const pinned = commits.get(library.repo);
    if (pinned && pinned.sha !== library.sha) throw new Error(`${where}: ${library.repo} is ${pinned.why} ${pinned.sha}, not ${library.sha}`);
    if (!pinned) commits.set(library.repo, {sha: library.sha, why: `${where}'s repository: its modules are all tested at that library's commit`});
    claim(library.repo, library.module, library.dir, where, kindOf(library));
  });
  if (!Array.isArray(group.members)) throw new Error('group members must be a list');
  const repos = new Set();
  group.members.forEach((member, i) => {
    const where = `members[${i}]`;
    fields(member, ['repo', 'sha', 'topics', 'modules'], where);
    if (typeof member.repo !== 'string' || !repoName.test(member.repo)) throw new Error(`${where}: repo ${JSON.stringify(member.repo)} isn't owner/name`);
    if (repos.has(member.repo)) throw new Error(`${member.repo} is a member twice: one entry lists all its modules`);
    repos.add(member.repo);
    if (typeof member.sha !== 'string' || !commit.test(member.sha)) throw new Error(`${member.repo}: sha ${JSON.stringify(member.sha)} isn't a full commit id`);
    const pinned = commits.get(member.repo);
    if (pinned && member.sha !== pinned.sha) throw new Error(`${member.repo} is ${pinned.why} ${pinned.sha}, not ${member.sha}`);
    if (!Array.isArray(member.topics) || member.topics.some(topic => !validTopic(topic))) throw new Error(`${member.repo}: topics must be a list of Forgejo topic names`);
    if (!Array.isArray(member.modules) || !member.modules.length) throw new Error(`${member.repo}: modules must list its modules in the group`);
    member.modules.forEach((module, j) => {
      const where = `${member.repo} modules[${j}]`;
      if (!v3) fields(module, ['path', 'dir'], where);
      else {
        if (!module || typeof module !== 'object') throw new Error(`${where} must be an object`);
        fields(module, ['path', 'dir', 'kind', ...(module.kind === 'cargo' ? ['root'] : [])], where);
        // The workspace root holds the crate: its folder or one above it.
        if (kind(module, where) === 'cargo') {
          const root = folder(module.root, `${where} root`);
          if (root !== '' && module.dir !== root && !String(module.dir).startsWith(`${root}/`)) throw new Error(`${where}: root "${root}" doesn't hold dir "${module.dir}"`);
        }
      }
      claim(member.repo, module.path, module.dir, where, kindOf(module));
    });
  });
  if (!libraries(group).some(library => library.repo === group.repo) && !repos.has(group.repo)) throw new Error(`${group.repo}, the tested pull request's repository, holds no library and is no member: its change wouldn't be in the workspace`);
  if ('images' in group) {
    if (!v3) throw new Error('group images are a version 3 group\'s');
    if (!Array.isArray(group.images)) throw new Error('group images must be a list');
    const imaged = new Set();
    group.images.forEach((image, i) => {
      const where = `images[${i}]`;
      fields(image, ['repo', 'sha', 'tag', 'topics'], where);
      if (typeof image.repo !== 'string' || !repoName.test(image.repo)) throw new Error(`${where}: repo ${JSON.stringify(image.repo)} isn't owner/name`);
      if (imaged.has(image.repo)) throw new Error(`${image.repo} has two images entries: one names its repository's images`);
      imaged.add(image.repo);
      // An image is a library repository's, built at the commit the batch lands.
      const library = group.libraries.find(entry => entry.repo === image.repo);
      if (!library) throw new Error(`${where}: ${image.repo} holds no library of the group, so the batch lands no commit of it to build`);
      if (image.sha !== library.sha) throw new Error(`${where}: ${image.repo} is at ${library.sha} in the group, not ${JSON.stringify(image.sha)}`);
      if (typeof image.tag !== 'string' || !/^v?\d[\w.+-]*$/.test(image.tag)) throw new Error(`${where}: tag ${JSON.stringify(image.tag)} isn't a release tag`);
      if (!Array.isArray(image.topics) || image.topics.some(topic => !validTopic(topic))) throw new Error(`${where}: topics must be a list of Forgejo topic names`);
    });
  }
  if ('release' in group) {
    if (!v3) throw new Error('a group release is a version 3 group\'s');
    fields(group.release, ['repo', 'sha', 'tag'], 'release');
    // The root's release, at the commit the batch lands: the group's own repository and commit.
    if (group.release.repo !== group.repo || group.release.sha !== group.sha) throw new Error(`release: ${JSON.stringify(group.release.repo)} at ${JSON.stringify(group.release.sha)} isn't the group's ${group.repo} at ${group.sha}`);
    if (typeof group.release.tag !== 'string' || !/^v?\d[\w.+-]*$/.test(group.release.tag)) throw new Error(`release: tag ${JSON.stringify(group.release.tag)} isn't a release tag`);
  }
  return group;
}

// The group's library modules, each with its repository and commit ({repo, sha, module, dir}):
// version 1's are all in the tested pull request's repository, at its commit.
export const libraries = group => group.libraries.map(library => group.version === 1 ? {repo: group.repo, sha: group.sha, ...library} : library);
// The Go library modules alone, which the Go jobs build (a version 3 group's Cargo ones are rust/group.mjs's).
export const goLibraries = group => libraries(group).filter(library => kindOf(library) === 'go');

// Where each member is tested: as its own pull request's go suite would test it, from its
// topics (config.mjs, inputs.mjs testJobs). Linux when its topics name Linux, or when it has
// test services, which check-services starts on Linux whatever its platforms; Windows when they
// name Windows. A repository without the go suite runs no Go tests of its own, so none here, nor
// one whose entries in the group are all Cargo ones; a member's modules here are its Go ones.
export function planGroup(group) {
  const members = group.members.map(entry => {
    const member = {...entry, modules: entry.modules.filter(module => kindOf(module) === 'go')};
    if (!member.modules.length) return {...member, linux: false, windows: false, services: {}, race: false, tofuProvider: false, cargo: false, skip: 'no Go module in the group'};
    const cfg = config(member.repo, member.topics, {files: [], read: () => null});
    if (!cfg.suites?.includes('go')) return {...member, linux: false, windows: false, services: {}, race: false, tofuProvider: false, cargo: false, skip: 'not in the go suite (no ci-go topic)'};
    const jobs = testJobs('go', cfg, () => true);
    return {...member, linux: jobs.linux || jobs.services, windows: jobs.windows, services: jobs.services ? {...cfg.service} : {},
      race: Boolean(cfg.go?.race?.length), tofuProvider: cfg.release?.tofuProvider === true, cargo: cfg.go?.cargo === true};
  });
  const on = platform => {
    const tested = members.filter(member => member[platform]);
    // Services run on the Linux runner's Docker network alone, as check-services runs there.
    return {members: tested.map(member => member.repo), services: platform === 'linux' ? Object.assign({}, ...tested.map(member => member.services)) : {},
      tofu: tested.some(member => member.tofuProvider), cargo: tested.some(member => member.cargo)};
  };
  return {members, linux: on('linux'), windows: on('windows')};
}

// Where a repository is checked out: the tested pull request's is the job's checkout, root; any
// other is cloned under _group/<owner>/<name>, one clone for its libraries and its member alike.
const checkout = (group, repo, root) => repo === group.repo ? root : path.join(root, workspaceDir, ...repo.split('/'));

// Every module in a platform's workspace: the library modules, then each tested member's, with
// the folder it is checked out in.
export function workspaceModules(group, plan, platform, root = '.') {
  const clone = repo => checkout(group, repo, root);
  return [
    ...goLibraries(group).map(library => ({path: library.module, dir: path.join(clone(library.repo), library.dir), repo: library.repo, library: true})),
    ...plan.members.filter(member => member[platform]).flatMap(member => member.modules.map(module => ({path: module.path, dir: path.join(clone(member.repo), module.dir), repo: member.repo, library: false}))),
  ];
}

// A go.mod's go and toolchain versions.
export function goVersions(text) {
  const go = text.match(/^go\s+(\S+)\s*$/m)?.[1], toolchain = text.match(/^toolchain\s+go(\S+)\s*$/m)?.[1];
  return {go, toolchain};
}
function versionKey(version) {
  const match = String(version).match(/^(\d+)\.(\d+)(?:\.(\d+))?(?:(rc|beta)(\d+))?$/);
  if (!match) throw new Error(`${version} isn't a Go version`);
  // A release candidate sorts before its release, a beta before both.
  return [+match[1], +match[2], match[3] === undefined ? -1 : +match[3], match[4] === 'beta' ? 0 : match[4] === 'rc' ? 1 : 2, +(match[5] || 0)];
}
export function compareGo(a, b) {
  const x = versionKey(a), y = versionKey(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
const newest = versions => versions.reduce((best, version) => best === undefined || compareGo(version, best) > 0 ? version : best, undefined);

// The workspace's go.work, written in _group: its go line the newest any module's go line asks
// for, which go.work must be at least, and a toolchain line when a module's toolchain (or go
// line) asks for a newer Go, so setup-go (which reads the toolchain line first) installs the
// newest any module asks for. dirs are relative to the go.work's folder, or absolute where no
// relative path reaches (another drive on Windows; companions.mjs).
export function renderWork(modules) {
  const go = newest(modules.map(module => goVersions(module.goMod).go).filter(Boolean));
  if (!go) throw new Error('no module in the group names a go version');
  const toolchain = newest(modules.map(module => { const {go: line, toolchain: chain} = goVersions(module.goMod); return chain || line; }).filter(Boolean));
  const use = modules.map(module => { const dir = module.dir.split(path.sep).join('/'); return path.isAbsolute(module.dir) || dir === '..' || dir.startsWith('../') ? dir : `./${dir}`; });
  return `go ${go}\n${compareGo(toolchain, go) > 0 ? `toolchain go${toolchain}\n` : ''}\nuse (\n${use.map(dir => `\t${dir}\n`).join('')})\n`;
}

// The module of a package path among the workspace's: the longest module path it falls under.
export function owner(pkg, modules) {
  let found;
  for (const module of modules) if ((pkg === module.path || pkg.startsWith(`${module.path}/`)) && (!found || module.path.length > found.path.length)) found = module;
  return found;
}

// go list -json's stream of objects, which go writes indented, each closing at column 0.
export function parseList(text) {
  return text.split(/^}\r?$/m).map(part => part.trim()).filter(Boolean).map(part => JSON.parse(`${part}\n}`));
}

const excluded = error => /build constraints exclude all Go files/.test(error?.Err || '');
// The member packages to test: each package of a member module whose build or tests import a
// package of a library module, at any depth (go list -deps -test's Deps of the package and its
// test variants), a package that fails to load on a library import included, so its failure is
// reported; a package with no Go files on this platform is left out. entries is go list -e -test
// -json over the member modules; modules every module in the workspace. Each member's packages, sorted.
export function selectPackages(entries, modules) {
  const libraries = modules.filter(module => module.library);
  const library = pkg => owner(pkg.replace(/ \[.*$/, ''), modules)?.library === true;
  const selected = new Map(), unbuilt = new Set();
  for (const entry of entries) {
    // A test variant (`p [p.test]`, `p_test [p.test]`) counts for its package; the generated
    // test main (`p.test`) adds nothing they don't.
    const base = entry.ForTest || entry.ImportPath;
    if (!entry.ForTest && / \[|\.test$/.test(entry.ImportPath)) continue;
    const module = owner(base, modules);
    if (!module || module.library) continue;
    if (excluded(entry.Error)) { if (!entry.ForTest) unbuilt.add(base); continue; }
    const errors = [entry.Error?.Err, ...(entry.DepsErrors || []).map(error => error.Err)].filter(Boolean).join('\n');
    if ((entry.Deps || []).some(library) || libraries.some(lib => errors.includes(lib.path))) {
      if (!selected.has(module.repo)) selected.set(module.repo, new Set());
      selected.get(module.repo).add(base);
    }
  }
  return new Map([...selected].map(([repo, set]) => [repo, [...set].filter(pkg => !unbuilt.has(pkg)).sort()]).filter(([, pkgs]) => pkgs.length));
}

// go vet's failing packages, from the `# <package>` line it writes before each one's findings
// (`# [<package>]` before a type error's).
export function vetFailures(text) {
  return [...new Set([...text.matchAll(/^# \[?([^\s\]]+)/gm)].map(match => match[1]))].sort();
}

// go test -json's events, turned into what a person reads (each package's result line, and a
// failed package's whole output) and the packages that failed.
export function testReport(print = line => process.stdout.write(line)) {
  const buffered = new Map(), done = new Map();
  const keep = (pkg, line) => { if (!buffered.has(pkg)) buffered.set(pkg, []); buffered.get(pkg).push(line); };
  return {
    add(event) {
      if (event.Action === 'build-output') return keep(event.ImportPath.replace(/ \[.*$/, ''), event.Output);
      const pkg = event.Package;
      if (!pkg) return;
      if (event.Action === 'output') {
        keep(pkg, event.Output);
        // Its result line (ok, FAIL, ?) when it ends.
        if (!event.Test && /^(ok|FAIL|\?)\s/.test(event.Output)) print(event.Output);
      } else if (!event.Test && ['pass', 'fail', 'skip'].includes(event.Action)) {
        done.set(pkg, event.Action);
        if (event.Action === 'fail') print(`--- output of ${pkg}\n${(buffered.get(pkg) || []).join('')}--- end of ${pkg}\n`);
      }
    },
    // The packages that failed: each that said so, and with the run failed, each tested package
    // that never finished (go stopped before it).
    failed(packages, status) {
      return packages.filter(pkg => done.get(pkg) === 'fail' || (status !== 0 && !done.has(pkg))).sort();
    },
  };
}

// Each member's result on a platform: skip where it isn't tested or nothing it builds imports the
// change here; fail with its failed packages; else pass.
export function results(plan, platform, selected, failed) {
  return Object.fromEntries(plan.members.map(member => {
    const packages = member[platform] ? selected.get(member.repo) || [] : [];
    if (!packages.length) return [member.repo, {result: 'skip', failed: []}];
    const bad = [...new Set(failed.get(member.repo) || [])].sort();
    return [member.repo, {result: bad.length ? 'fail' : 'pass', failed: bad}];
  }));
}
export const resultLine = (platform, members) => `${marker} ${JSON.stringify({platform, members})}`;

// ---- what the job runs ----

const goEnv = (extra = {}) => childEnvironment(extra);
function git(args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {cwd, env, stdio: ['ignore', 'ignore', 'pipe']});
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`git ${args[0]}: exit ${code}: ${error.trim().slice(0, 500)}`)));
  });
}
// The repositories a platform's workspace fetches, {repo, sha} once each: every library's and
// every member's tested there, but the tested pull request's own, which is the job's checkout.
export function fetches(group, plan, platform, kind = 'go') {
  const repos = new Map();
  for (const {repo, sha} of [...libraries(group).filter(library => kindOf(library) === kind), ...plan.members.filter(member => member[platform])]) if (repo !== group.repo && !repos.has(repo)) repos.set(repo, sha);
  return [...repos].map(([repo, sha]) => ({repo, sha}));
}

// Each repository at its commit, a shallow fetch of that commit alone, four at a time; url gives
// where a repository is fetched.
export async function cloneRepositories(repos, {root = '.', url, env = process.env, limit = 4} = {}) {
  const queue = [...repos], failures = [];
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const {repo, sha} = next, dir = path.join(root, workspaceDir, ...repo.split('/')), started = Date.now();
      try {
        fs.rmSync(dir, {recursive: true, force: true});
        fs.mkdirSync(dir, {recursive: true});
        await git(['init', '-q', dir], env);
        await git(['-C', dir, 'fetch', '-q', '--depth', '1', '--no-tags', url(repo), sha], env);
        await git(['-C', dir, '-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD'], env);
        console.log(`cloned ${repo} at ${sha.slice(0, 12)} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
      } catch (error) { failures.push(`${repo}: ${error.message}`); }
    }
  };
  await Promise.all(Array.from({length: limit}, work));
  if (failures.length) throw new Error(`couldn't fetch every repository:\n${failures.join('\n')}`);
}

// Each module's go.mod, checked to name the module the group says is there.
export function readModules(modules) {
  return modules.map(module => {
    const file = path.join(module.dir, 'go.mod');
    if (!fs.existsSync(file)) throw new Error(`${module.repo}: no go.mod in ${module.dir} for ${module.path}`);
    const goMod = fs.readFileSync(file, 'utf8'), named = parseGoMod(goMod).module;
    if (named !== module.path) throw new Error(`${module.repo}: ${file} names ${named}, not ${module.path}`);
    return {...module, goMod};
  });
}

export async function prepare(group, plan, platform, {root = '.', url, env} = {}) {
  const members = plan.members.filter(member => member[platform]), repos = fetches(group, plan, platform);
  await cloneRepositories(repos, {root, url, env});
  const modules = readModules(workspaceModules(group, plan, platform, root));
  const work = renderWork(modules.map(module => ({...module, dir: path.relative(path.join(root, workspaceDir), module.dir) || '.'})));
  fs.mkdirSync(path.join(root, workspaceDir), {recursive: true});
  fs.writeFileSync(path.join(root, workspaceDir, 'go.work'), work);
  console.log(`${platform} workspace: ${modules.length} modules (${goLibraries(group).length} library, ${members.length} member repositories, ${repos.length} fetched)\n${work}`);
  return modules;
}

function goCapture(args, {env, cwd}) {
  const result = spawnSync('go', args, {env, cwd, encoding: 'utf8', maxBuffer: 1 << 30});
  if (result.error) throw result.error;
  return result;
}
function goTest(args, {env, cwd}, report) {
  return new Promise((resolve, reject) => {
    const child = spawn('go', args, {env, cwd, stdio: ['ignore', 'pipe', 'inherit']});
    let rest = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try { report.add(JSON.parse(line)); } catch { process.stdout.write(`${line}\n`); }
      }
    });
    child.on('error', reject);
    child.on('close', code => { if (rest.trim()) try { report.add(JSON.parse(rest)); } catch { process.stdout.write(`${rest}\n`); } resolve(code); });
  });
}

export async function test(group, plan, platform, {root = '.'} = {}) {
  const modules = readModules(workspaceModules(group, plan, platform, root));
  // Our modules outside the workspace come from Forgejo, as for any one repository's tests.
  goEnvironment(modules.map(module => module.goMod).join('\n'));
  if (plan[platform].tofu) tofuAcceptance();
  const env = goEnv({GOWORK: path.resolve(root, workspaceDir, 'go.work')});
  const go = {env, cwd: root};
  const members = plan.members.filter(member => member[platform]);
  const patterns = modules.filter(module => !module.library).map(module => {
    const dir = path.relative(root, module.dir).split(path.sep).join('/');
    return dir ? `./${dir}/...` : './...';
  });
  console.log(`== which member packages build the change (go list -deps -test over ${patterns.length} modules)`);
  const listed = goCapture(['list', '-e', '-test', '-json=ImportPath,ForTest,Deps,Error,DepsErrors', ...patterns], go);
  if (listed.stderr.trim()) process.stdout.write(listed.stderr);
  // With -e a package's own errors are in its entry; an exit here is the workspace's (go.work,
  // a module's go.mod), which tests no member, so the job fails without a result line.
  if (listed.status !== 0) throw new Error(`go list over the workspace exited ${listed.status}: the workspace doesn't load`);
  const selected = selectPackages(parseList(listed.stdout), modules);
  for (const member of members) {
    const pkgs = selected.get(member.repo) || [];
    console.log(`${member.repo}: ${pkgs.length ? `${pkgs.length} packages: ${pkgs.join(' ')}` : 'no package builds the change'}`);
  }
  const packages = [...selected.values()].flat();
  const failed = new Map(), fail = pkg => { const {repo} = owner(pkg, modules); if (!failed.has(repo)) failed.set(repo, []); failed.get(repo).push(pkg); };
  if (packages.length) {
    console.log(`== go vet (${packages.length} packages)`);
    const vet = goCapture(['vet', ...packages], go);
    process.stdout.write(vet.stdout + vet.stderr);
    if (vet.status !== 0) {
      const named = (result, pkgs) => vetFailures(result.stdout + result.stderr).filter(pkg => pkgs.includes(pkg));
      const found = named(vet, packages);
      // A failure vet names no package for (a load error) is found by vetting each member alone.
      if (found.length) found.forEach(fail);
      else for (const pkgs of selected.values()) {
        const one = goCapture(['vet', ...pkgs], go);
        if (one.status !== 0) (named(one, pkgs).length ? named(one, pkgs) : pkgs).forEach(fail);
      }
    }
    console.log(`== go test (${packages.length} packages; the test cache replays what the change didn't touch)`);
    const report = testReport();
    const status = await goTest(['test', '-json', ...packages], go, report);
    report.failed(packages, status).forEach(fail);
    // With the go-race topic a member's packages run again under the race detector, which needs
    // cgo; the Linux runner has it (go/test.mjs).
    const race = platform === 'linux' ? members.filter(member => member.race).flatMap(member => selected.get(member.repo) || []) : [];
    if (race.length) {
      console.log(`== go test -race (${race.length} packages of go-race members)`);
      const raced = testReport();
      raced.failed(race, await goTest(['test', '-race', '-json', ...race], {...go, env: {...env, CGO_ENABLED: '1'}}, raced)).forEach(fail);
    }
  }
  const outcome = results(plan, platform, selected, failed);
  console.log(`== ${platform} results`);
  for (const member of members) {
    const {result, failed: bad} = outcome[member.repo];
    console.log(`${result.padEnd(4)}  ${member.repo}${bad.length ? `: ${bad.join(' ')}` : ''}`);
  }
  console.log(resultLine(platform, outcome));
  return outcome;
}

// Where prepare fetches each repository, and git's environment for it: Forgejo, signed in with
// the job's read token (actions/forgejo-token).
export function fetchAccess(env = process.env) {
  const server = (env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');
  if (!env.TOKEN) throw new Error('prepare fetches the members with the job\'s read token (actions/forgejo-token): TOKEN');
  const basic = Buffer.from(`x-access-token:${env.TOKEN}`).toString('base64');
  return {url: repo => `${server}/${repo}.git`,
    env: {...env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${server}/.extraheader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`}};
}

// The run's dispatch, checked against its group: a pull request number, and the repository and
// commit the group tests, which the run's jobs' events name.
export function checkDispatch(group, env = process.env) {
  if (!/^[1-9]\d*$/.test(env.PR || '')) throw new Error(`pr ${JSON.stringify(env.PR)} isn't a pull request number`);
  if (env.GITHUB_REPOSITORY && env.GITHUB_REPOSITORY !== group.repo) throw new Error(`the group is ${group.repo}'s, dispatched in ${env.GITHUB_REPOSITORY}`);
  if (env.GITHUB_SHA && env.GITHUB_SHA !== group.sha) throw new Error(`dispatched at ${env.GITHUB_SHA}, but the group tests ${group.sha}: the branch moved; anvil dispatches again for its new head`);
}

export function describe(group, plan) {
  console.log(`group (version ${group.version}) for ${group.repo} at ${group.sha.slice(0, 12)}`);
  for (const library of libraries(group)) console.log(`  library ${library.module} (${kindOf(library)}) from ${library.repo} at ${library.sha.slice(0, 12)}`);
  for (const member of plan.members) {
    const where = member.skip || [member.linux && `linux${Object.keys(member.services).length ? ` with ${Object.keys(member.services).join(', ')}` : ''}`, member.windows && 'windows'].filter(Boolean).join(' and ');
    console.log(`  ${member.repo} at ${member.sha.slice(0, 12)}: ${where}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, platform] = process.argv.slice(2);
  if (['prepare', 'test'].includes(command) && !platforms.includes(platform)) throw new Error(`group.mjs ${command} linux|windows`);
  const group = parseGroup(process.env.GROUP ?? '');
  const plan = planGroup(group);
  if (command === 'plan') {
    checkDispatch(group);
    describe(group, plan);
    output('sha', group.sha);
    output('suite-sha', suiteCommit());
    for (const name of platforms) {
      output(`test-${name}`, plan[name].members.length > 0);
      output(`tofu-${name}`, plan[name].tofu);
      output(`cargo-${name}`, plan[name].cargo);
    }
    output('services', Object.keys(plan.linux.services).length > 0);
    output('tofu', tofuVersion);
  } else if (command === 'prepare') {
    await prepare(group, plan, platform, fetchAccess());
  } else if (command === 'services') {
    await startServices(plan.linux.services);
  } else if (command === 'test') {
    const members = await test(group, plan, platform);
    if (Object.values(members).some(member => member.result === 'fail')) process.exitCode = 1;
  } else throw new Error('group.mjs plan | prepare <platform> | services | test <platform>');
}
