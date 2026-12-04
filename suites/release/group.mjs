// The prebuild run (release/group.yml; MQ-11, anvil stage 6b): a landing's release builds, made
// while its library change is still a pull request. anvil (merge-queue) plans the landing
// without pushing anything: the tag the library takes, each member's bump commit (built in its
// clone with a fixed author, committer and date, so the same commit can be made again here) and
// the tag each member's release will take. It serves the not-yet-tagged library versions to Go
// through its module proxy (merge-queue README, Module proxy), so these builds record real
// versions, and dispatches this run on the library pull request's head with the plan's id and
// digest. Once the landing pushes a planned commit, that commit's release run takes these files
// instead of building (prior-build.mjs findAnvil), so nothing compiles after the merge.
//
// group.mjs plan               fetch the plan, check its digest, recreate each planned commit and
//                              check its SHA, attest each member's build fingerprint at its planned
//                              tag (CI_PREBUILT_V1), and name the builds each runner makes
// group.mjs prepare <platform> recreate the commits of the members this runner builds
// group.mjs build <platform>   build each of those members' parts with the release suite's own
//                              build.mjs, keeping each app's files as an artifact as it finishes
//
// The plan, served at https://merge-queue.home.romaine.life/prebuild/<id>.json to a Forgejo
// token that reads the library's repository (as the module proxy is), version 1:
//
//   {"version":1,"id","repo","head","members":[{"repo","prebuild","topics","tag","parent","commit",
//     "message","author":{"name","email","date"},"committer":{"name","email","date"},
//     "files":[{"path","mode","content"} | {"path","deleted":true}]}]}
//
//   and, when a crate of the library has Rust users, "library":{"repo","parent","tree","commit",
//   "tag","message","author","committer"}
//
// repo and head are the library's repository and pull request head (the run's own). A member's
// commit is parent with files written over it (content is the file's bytes in base64, mode 100644
// or 100755) and the message, author and committer given, each date git's raw "<seconds> <zone>".
// A member that isn't prebuild (a module, a nested module, anything anvil builds after landing)
// is left out of the run. A set's member (MQ-13) is a member like any other: its commit is its pull
// request's change merged onto parent with the versions it takes, so its files are every file that
// change writes too, its author the pull request's opener and its committer merge-queue.
//
// A Rust user's planned Cargo.lock records the commit its crates' tags name, so anvil makes the
// library's landing commit itself rather than leaving it to a squash merge: library is the head's
// tree on the default branch's parent, made from its message, author and committer. Each crate a
// building member's planned lock takes at a planned commit (the library's, or another member's
// bump) is read from a repository of the run's own holding that commit at its predicted tag, made
// again here and checked as a member's commit is; cargo reaches it through git's insteadOf, with a
// CARGO_HOME of the job's own, so a predicted tag never enters the runner's shared cargo caches.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {output, suites, hash, safePath, suiteCommit} from '../lib.mjs';
import {config} from '../config.mjs';
import {validTopic} from '../topics.mjs';
import {canonical, tree} from '../fingerprints.mjs';
import {audiences, jobToken} from '../forgejo-token.mjs';
import {artifactClient, zipFolder} from '../artifacts.mjs';
import {anvil, buildInputs, fetchPlan, inputDigests, prebuiltName, suiteInputs} from './prior-build.mjs';
import {shape} from './predict.mjs';
import {addGitConfig} from '../rust/environment.mjs';
export {anvil, fetchPlan};

export const marker = 'CI_PREBUILT_V1';
export const workspaceDir = '_prebuild';
export const platforms = {linux: 'ubuntu-latest', windows: 'windows-latest'};
// The toolchains these jobs set up; a member whose release needs another builds after landing.
export const toolchains = ['go', 'rust', 'dotnet'];
// How long a prebuilt app's files are kept: a landing follows its group test within hours.
export const retentionDays = 3;
export const artifactName = prebuiltName;

const repoName = /^[\w.-]+\/[\w.-]+$/;
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const planID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function fields(value, names, where, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} must be an object`);
  const unknown = Object.keys(value).filter(key => !names.includes(key) && !optional.includes(key));
  if (unknown.length) throw new Error(`${where}: unknown field ${unknown.join(', ')}`);
  const missing = names.filter(key => !(key in value));
  if (missing.length) throw new Error(`${where} needs ${missing.join(', ')}`);
}
function person(value, where) {
  fields(value, ['name', 'email', 'date'], where);
  for (const key of ['name', 'email']) if (typeof value[key] !== 'string' || !value[key] || /[<>\n\0]/.test(value[key])) throw new Error(`${where}: ${key} ${JSON.stringify(value[key])} can't be a git identity`);
  if (typeof value.date !== 'string' || !/^\d{1,12} [+-]\d{4}$/.test(value.date)) throw new Error(`${where}: date ${JSON.stringify(value.date)} isn't git's raw "<seconds> <zone>"`);
}

// The run's input: the plan's id and the SHA-256 of its JSON, as anvil served it.
export function parseInput(text) {
  let input;
  try { input = JSON.parse(text); } catch (error) { throw new Error(`plan isn't JSON: ${error.message}`); }
  fields(input, ['id', 'digest'], 'plan');
  if (typeof input.id !== 'string' || !planID.test(input.id)) throw new Error(`plan id ${JSON.stringify(input.id)} isn't a plan anvil names`);
  if (typeof input.digest !== 'string' || !/^[0-9a-f]{64}$/.test(input.digest)) throw new Error('plan digest must be the SHA-256 of its JSON, in hex');
  return input;
}

// The plan, checked whole against the run that builds it.
export function parsePlan(bytes, input, {repository, sha} = {}) {
  if (hash(bytes) !== input.digest) throw new Error(`plan ${input.id} isn't the one dispatched: its SHA-256 is ${hash(bytes)}, not ${input.digest}`);
  let plan;
  try { plan = JSON.parse(Buffer.from(bytes).toString('utf8')); } catch (error) { throw new Error(`plan ${input.id} isn't JSON: ${error.message}`); }
  fields(plan, ['version', 'id', 'repo', 'head', 'members'], 'plan', ['library']);
  if (plan.version !== 1) throw new Error(`plan version ${JSON.stringify(plan.version)}: this run reads version 1`);
  if (plan.id !== input.id) throw new Error(`plan ${input.id} calls itself ${plan.id}`);
  if (typeof plan.repo !== 'string' || !repoName.test(plan.repo)) throw new Error(`plan repo ${JSON.stringify(plan.repo)} isn't owner/name`);
  if (typeof plan.head !== 'string' || !commit.test(plan.head)) throw new Error(`plan head ${JSON.stringify(plan.head)} isn't a full commit id`);
  if (repository && repository !== plan.repo) throw new Error(`the plan is ${plan.repo}'s, dispatched in ${repository}`);
  if (sha && sha !== plan.head) throw new Error(`dispatched at ${sha}, but the plan builds on ${plan.head}: the branch moved; anvil dispatches again for its new head`);
  if (plan.library !== undefined) {
    const library = plan.library;
    fields(library, ['repo', 'parent', 'tree', 'commit', 'tag', 'message', 'author', 'committer'], 'library');
    if (library.repo !== plan.repo) throw new Error(`library: repo ${JSON.stringify(library.repo)} isn't the plan's library, ${plan.repo}`);
    for (const key of ['parent', 'tree', 'commit']) if (typeof library[key] !== 'string' || !commit.test(library[key])) throw new Error(`library: ${key} ${JSON.stringify(library[key])} isn't a full object id`);
    if (typeof library.tag !== 'string' || !/^[\w.+-]+$/.test(library.tag)) throw new Error(`library: tag ${JSON.stringify(library.tag)} isn't a release tag`);
    if (typeof library.message !== 'string' || !library.message || library.message.includes('\0')) throw new Error('library: message must be the commit\'s text');
    person(library.author, 'library author');
    person(library.committer, 'library committer');
  }
  if (!Array.isArray(plan.members)) throw new Error('plan members must be a list');
  const repos = new Set();
  plan.members.forEach((member, i) => {
    const where = `members[${i}]`;
    fields(member, ['repo', 'prebuild'], where, ['topics', 'tag', 'parent', 'commit', 'message', 'author', 'committer', 'files']);
    if (typeof member.repo !== 'string' || !repoName.test(member.repo)) throw new Error(`${where}: repo ${JSON.stringify(member.repo)} isn't owner/name`);
    if (repos.has(member.repo)) throw new Error(`${member.repo} is in the plan twice`);
    repos.add(member.repo);
    if (typeof member.prebuild !== 'boolean') throw new Error(`${member.repo}: prebuild must be true or false`);
    if (!member.prebuild) return;
    fields(member, ['repo', 'prebuild', 'topics', 'tag', 'parent', 'commit', 'message', 'author', 'committer', 'files'], member.repo);
    if (!Array.isArray(member.topics) || member.topics.some(topic => !validTopic(topic))) throw new Error(`${member.repo}: topics must be a list of Forgejo topic names`);
    if (typeof member.tag !== 'string' || !/^[\w.+-]+$/.test(member.tag)) throw new Error(`${member.repo}: tag ${JSON.stringify(member.tag)} isn't a release tag`);
    for (const key of ['parent', 'commit']) if (typeof member[key] !== 'string' || !commit.test(member[key])) throw new Error(`${member.repo}: ${key} ${JSON.stringify(member[key])} isn't a full commit id`);
    if (typeof member.message !== 'string' || !member.message || member.message.includes('\0')) throw new Error(`${member.repo}: message must be the commit's text`);
    person(member.author, `${member.repo} author`);
    person(member.committer, `${member.repo} committer`);
    if (!Array.isArray(member.files) || !member.files.length) throw new Error(`${member.repo}: files must list what the bump writes`);
    const paths = new Set();
    member.files.forEach((file, j) => {
      const at = `${member.repo} files[${j}]`;
      if (file?.deleted === true) fields(file, ['path', 'deleted'], at); else fields(file, ['path', 'mode', 'content'], at);
      try { safePath(file.path); } catch { throw new Error(`${at}: ${JSON.stringify(file.path)} isn't a repository-relative path`); }
      if (paths.has(file.path)) throw new Error(`${at}: ${file.path} is written twice`);
      paths.add(file.path);
      if (file.deleted) return;
      if (!['100644', '100755'].includes(file.mode)) throw new Error(`${at}: mode ${JSON.stringify(file.mode)} isn't a file's (100644 or 100755)`);
      if (typeof file.content !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.content)) throw new Error(`${at}: content must be the file's bytes in base64`);
    });
  });
  return plan;
}
export const prebuilt = plan => plan.members.filter(member => member.prebuild);

// ---- recreating a planned commit ----

// A command's output, once it has exited 0 and taken all of input (when given). Without input
// its stdin is closed from the start, so nothing is ever written to a process that reads none.
// With input, the write's end or failure and the process's exit are both awaited: a process that
// exits before reading it all (git refusing at once) fails the call with what it said on stderr,
// never as a write to a closed pipe left behind (EPIPE).
export function spawnWith(command, args, {cwd, env = process.env, input, name = command} = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']});
    const out = [], err = [];
    let exit = null, written = input === undefined, writeError = null;
    const said = () => { const text = Buffer.concat(err).toString('utf8').trim().slice(0, 500); return text ? `: ${text}` : ''; };
    const settle = () => {
      if (!exit || !written) return;
      if (exit.error) reject(exit.error);
      else if (exit.code !== 0) reject(new Error(`${name}: exit ${exit.code}${said()}`));
      else if (writeError) reject(new Error(`${name}: exited before reading its input (${writeError.code || writeError.message})${said()}`));
      else resolve(Buffer.concat(out).toString('utf8').trim());
    };
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', error => { exit = {error}; written = true; settle(); });
    child.on('close', code => { exit ??= {code}; settle(); });
    if (input !== undefined) {
      child.stdin.on('error', error => { writeError ??= error; written = true; settle(); });
      child.stdin.end(input, () => { written = true; settle(); });
    }
  });
}
const git = (args, options = {}) => spawnWith('git', args, {...options, name: `git ${args.find(arg => !arg.startsWith('-') && !arg.includes('='))}`});
const raw = value => `${value.name} <${value.email}> ${value.date}`;

// The member's planned commit made again in dir, byte for byte: its parent fetched alone, the
// planned files written over its tree, and the commit made from the plan's message, author,
// committer and dates. A SHA that differs from the plan's fails, naming the repository: the build
// would otherwise not be of the commit the landing pushes. The commit is then checked out.
// No user configuration (a signing key, an encoding, hooks) may change the commit git makes.
const quietGit = env => ({...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'});
// The member's planned tree in the repository at cwd, which holds its parent: the parent's tree
// with the planned files written over it, in the index (GIT_INDEX_FILE when env names one).
async function plannedTree(member, cwd, quiet) {
  await git(['read-tree', member.parent], {cwd, env: quiet});
  for (const file of member.files) {
    if (file.deleted) { await git(['update-index', '--force-remove', '--', file.path], {cwd, env: quiet}); continue; }
    const oid = await git(['hash-object', '-w', '--no-filters', '--stdin'], {cwd, env: quiet, input: Buffer.from(file.content, 'base64')});
    await git(['update-index', '--add', '--cacheinfo', `${file.mode},${oid},${file.path}`], {cwd, env: quiet});
  }
  return git(['write-tree'], {cwd, env: quiet});
}
// The planned commit of treeID on its parent, from the plan's message, author, committer and dates,
// failing naming the repository when it isn't the one the plan says anvil holds.
async function plannedCommit(planned, treeID, cwd, quiet, what = 'the planned commit') {
  const made = await git(['-c', 'i18n.commitEncoding=UTF-8', '-c', 'commit.gpgSign=false', 'commit-tree', '--no-gpg-sign', treeID, '-p', planned.parent], {cwd, input: Buffer.from(planned.message, 'utf8'), env: {...quiet,
    GIT_AUTHOR_NAME: planned.author.name, GIT_AUTHOR_EMAIL: planned.author.email, GIT_AUTHOR_DATE: planned.author.date,
    GIT_COMMITTER_NAME: planned.committer.name, GIT_COMMITTER_EMAIL: planned.committer.email, GIT_COMMITTER_DATE: planned.committer.date}});
  if (made !== planned.commit) throw new Error(`${planned.repo}: ${what} made again is ${made}, not ${planned.commit}: the plan doesn't describe the commit anvil holds (parent ${planned.parent}, author ${raw(planned.author)}, committer ${raw(planned.committer)})`);
  return made;
}

export async function recreate(member, dir, {url, env = process.env, log = console.log} = {}) {
  const started = Date.now(), cwd = dir;
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const quiet = quietGit(env);
  await git(['init', '-q', dir], {env: quiet});
  await git(['fetch', '-q', '--depth', '1', '--no-tags', url, member.parent], {cwd, env});
  const made = await plannedCommit(member, await plannedTree(member, cwd, quiet), cwd, quiet);
  // Checked out as a release job's actions/checkout checks it out, with the runner's own settings.
  await git(['-c', 'advice.detachedHead=false', 'checkout', '-q', '-f', made], {cwd, env});
  // The build's output isn't the repository's: left untracked, Go stamps the release +dirty.
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '/dist/\n');
  log(`${member.repo}: made ${made.slice(0, 12)} again on ${member.parent.slice(0, 12)} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  return made;
}
export const memberDir = (root, repo) => path.join(root, workspaceDir, ...repo.split('/'));

// Each member at its planned commit, four at a time.
export async function recreateAll(members, {root = '.', url, env, limit = 4} = {}) {
  const queue = [...members], failures = [];
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try { await recreate(next, memberDir(root, next.repo), {url: url(next.repo), env}); }
      catch (error) { failures.push(error.message); }
    }
  };
  await Promise.all(Array.from({length: limit}, work));
  if (failures.length) throw new Error(`couldn't make every planned commit:\n${failures.join('\n')}`);
}

// ---- the crates a planned bump takes ----

// A Cargo.lock's git sources, each URL as the lock writes it (without its query) and the commit
// it records.
export function lockSources(text) {
  return [...String(text).matchAll(/^source = "git\+([^"?#]+)(?:\?[^"#]*)?#([0-9a-f]{40}|[0-9a-f]{64})"\s*$/gm)].map(([, url, commit]) => ({url, commit}));
}
// The owner/name a git source names, lower case as Forgejo matches it, whatever its host (the
// work machines' GitHub copy names the same repository).
export const sourceRepo = url => url.match(/^https?:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\.git)?\/?$/)?.[1]?.toLowerCase() ?? null;
const plannedLocks = member => (member.files || []).filter(file => !file.deleted && path.posix.basename(file.path) === 'Cargo.lock').map(file => Buffer.from(file.content, 'base64').toString('utf8'));

// The planned commits the given members' planned locks take, each to be held at its predicted tag:
// the library's landing commit, and any member's bump (a crate of a member another member takes).
export function takenCrates(plan, members) {
  const taken = new Set(members.flatMap(plannedLocks).flatMap(lockSources).map(source => source.commit));
  return [...(plan.library ? [plan.library] : []), ...prebuilt(plan)].filter(entry => taken.has(entry.commit));
}
// Where the run keeps repo's plan repository: beside the members' checkouts, under a folder no
// Forgejo owner can be named.
export const planRepoDir = (root, repo) => path.join(root, workspaceDir, '.plans', ...repo.split('/')) + '.git';

// entry's planned commit, made again in a bare repository at dir and held at its predicted tag:
// the library's landing commit is its tree (which must be head's) on its parent, a member's bump
// its planned files over its parent. Whole, the repository has its parent's history and its tags
// from Forgejo, since cargo's git takes no ref from a shallow repository and a lock may take
// another tag of it; shallow (the plan job's check) it has only what the commit needs.
export async function planRepo(entry, dir, {url, env = process.env, head, shallow = false, log = console.log} = {}) {
  const started = Date.now(), library = 'tree' in entry, quiet = quietGit(env);
  dir = path.resolve(dir);
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(path.dirname(dir), {recursive: true});
  await git(['init', '-q', '--bare', dir], {env: quiet});
  const wants = library ? [entry.parent, head] : [entry.parent];
  await git(['fetch', '-q', '--no-tags', ...(shallow ? ['--depth', '1'] : []), url, ...wants, ...(shallow ? [] : ['+refs/tags/*:refs/tags/*'])], {cwd: dir, env});
  let treeID;
  if (library) {
    treeID = await git(['rev-parse', `${head}^{tree}`], {cwd: dir, env: quiet});
    if (treeID !== entry.tree) throw new Error(`${entry.repo}: the plan's landing commit has tree ${entry.tree}, but the head ${head} has ${treeID}: the plan isn't of this head`);
  } else {
    // update-index wants a work tree, which none of these commands reads or writes: an empty one
    // beside the repository, with an index of its own, both removed after.
    const index = `${dir}.index`, work = `${dir}.work`;
    fs.mkdirSync(work, {recursive: true});
    try { treeID = await plannedTree(entry, dir, {...quiet, GIT_DIR: dir, GIT_WORK_TREE: work, GIT_INDEX_FILE: index}); }
    finally { fs.rmSync(index, {force: true}); fs.rmSync(work, {recursive: true, force: true}); }
  }
  const made = await plannedCommit(entry, treeID, dir, quiet, library ? 'the landing commit' : 'the planned commit');
  if (!shallow) {
    // A tag Forgejo already has isn't the one the release will make: the plan is out of date.
    try { await git(['update-ref', `refs/tags/${entry.tag}`, made, ''], {cwd: dir, env: quiet}); }
    catch (error) { throw new Error(`${entry.repo}: can't hold ${made.slice(0, 12)} at ${entry.tag}, its predicted tag: ${error.message}`); }
    // Its default branch is the commit, as Forgejo's is once it lands: cargo's fetch asks for HEAD
    // too, and fails on a HEAD that names no branch.
    await git(['update-ref', 'refs/heads/main', made], {cwd: dir, env: quiet});
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], {cwd: dir, env: quiet});
  }
  log(`${entry.repo}: made ${library ? 'its landing commit' : 'its planned bump'} ${made.slice(0, 12)} again${shallow ? '' : ` and holds it at ${entry.tag}`} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  return made;
}
// Each taken crate's repository, four at a time.
export async function planRepos(entries, {root = '.', url, env, head, limit = 4, log} = {}) {
  const queue = [...entries], failures = [];
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try { await planRepo(next, planRepoDir(root, next.repo), {url: url(next.repo), env, head, log}); }
      catch (error) { failures.push(error.message); }
    }
  };
  await Promise.all(Array.from({length: limit}, work));
  if (failures.length) throw new Error(`couldn't hold every planned crate at its tag:\n${failures.join('\n')}`);
}

// The git sources of every Cargo.lock in the checkout at dir.
export function checkoutSources(dir) {
  const listed = spawnSync('git', ['ls-files', '-z', '--', 'Cargo.lock', ':(glob)**/Cargo.lock'], {cwd: dir, encoding: 'utf8'});
  if (listed.status !== 0) throw new Error(`git ls-files in ${dir}: ${listed.stderr || listed.error?.message}`);
  return listed.stdout.split('\0').filter(Boolean).flatMap(file => lockSources(fs.readFileSync(path.join(dir, file), 'utf8')));
}
// The git settings that send cargo's fetch of each taken crate's repository to its plan
// repository, by the URL each lock writes. Git takes the longest insteadOf that matches, and as a
// prefix, so every other git source routes to itself: a repository whose name starts with a
// taken one's (fzt-picker, fzt) still reaches Forgejo.
export function cargoRoutes(sources, held) {
  const routes = new Map();
  for (const {url} of sources) {
    const dir = held.get(sourceRepo(url));
    routes.set(url, dir ? pathToFileURL(dir).href : url);
  }
  return [...routes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([from, to]) => [`url.${to}.insteadOf`, from]);
}

// ---- what each member builds ----

// The Go a release's build job installs for the repository (actions/setup-go reads go.mod's
// toolchain line, else its go line), and the Rust (actions/rust-toolchain project: the
// repository's own pin file, else stable).
export function goToolchain(dir) {
  const file = path.join(dir, 'go.mod');
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  return text.match(/^toolchain\s+go(\S+)\s*$/m)?.[1] || text.match(/^go\s+(\S+)\s*$/m)?.[1] || null;
}
export function rustToolchain(dir) {
  for (const name of ['rust-toolchain.toml', 'rust-toolchain']) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
  }
  return 'stable';
}

// A member's release as the prebuild sees it, in its checkout (the working directory): its parts,
// its fingerprint at the planned tag, and why it isn't built here when it isn't. topics are the
// plan's, which the release run reads from Forgejo again; a difference fails the match after
// landing, and the release builds.
export function memberRelease(member) {
  const cfg = config(member.repo, member.topics);
  if (!cfg.suites?.includes('release')) return {skip: 'not on the release suite'};
  const release = shape(cfg);
  if (release.module) return {skip: 'a module: its release builds nothing'};
  if (release.external.length) return {skip: `its release has external parts (${release.external.map(part => part.id).join(', ')}), built by its own workflow`};
  if (release.image) return {skip: `its release joins a ${release.image} image`};
  const other = [...new Set(release.parts.map(part => part.toolchain))].filter(kind => !toolchains.includes(kind));
  if (other.length) return {skip: `its release builds with ${other.join(', ')}, which the prebuild doesn't set up`};
  const plan = {matrix: {include: release.parts}};
  const inputs = buildInputs({cfg, version: member.tag, entries: tree(), plan, suite: suiteInputs([...new Set(release.parts.map(part => part.toolchain))]), repository: member.repo});
  // The fingerprint and its inputs' digests, which a release whose fingerprint differs compares
  // with its own to name what differs (prior-build.mjs findAnvil).
  return {parts: release.parts, fingerprint: hash(canonical(inputs)), inputs: inputDigests(inputs), go: release.parts.some(part => part.toolchain === 'go' || part.go) ? goToolchain('.') : null, rust: release.parts.some(part => part.toolchain === 'rust') ? rustToolchain('.') : null};
}
// The most common of a list (the first of the most common).
const commonest = values => [...values.reduce((counts, value) => counts.set(value, (counts.get(value) || 0) + 1), new Map())].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

// Which members build, and what each runner sets up. A runner's job sets up one Go and one Rust,
// as a release's build job does for its one repository, so a member needing another than most
// do builds after landing instead; the rest share them. releases: [{member, release}].
export function assign(releases) {
  const ready = releases.filter(entry => !entry.release.skip);
  const go = commonest(ready.map(entry => entry.release.go).filter(Boolean)), rust = commonest(ready.map(entry => entry.release.rust).filter(Boolean));
  const chosen = [], skipped = [];
  for (const entry of releases) {
    const {member, release} = entry;
    let skip = release.skip;
    if (!skip && release.go && release.go !== go) skip = `it builds with Go ${release.go}; this run's builds use Go ${go}`;
    if (!skip && release.rust && release.rust !== rust) skip = 'its Rust toolchain pin differs from the other members\'';
    if (skip) skipped.push({repo: member.repo, why: skip}); else chosen.push(entry);
  }
  const runners = {};
  for (const [platform, runner] of Object.entries(platforms)) {
    const builds = chosen.flatMap(({member, release}) => release.parts.filter(part => part.runner === runner).map(part => ({repo: member.repo, ...part})));
    // A Rust part whose build runs Go (go: true, release/plan.mjs) needs the Go too.
    const first = kind => builds.find(build => build.toolchain === kind || kind === 'go' && build.go)?.repo;
    runners[platform] = {
      builds,
      // The member whose go.mod setup-go reads, and whose pin rust-toolchain reads: any one does.
      go: first('go') ? `${workspaceDir}/${first('go')}/go.mod` : '',
      rust: first('rust') ? `${workspaceDir}/${first('rust')}` : '',
      rustTargets: [...new Set(builds.filter(build => build.toolchain === 'rust').map(build => build.installTarget).filter(Boolean))].join(','),
      dotnet: builds.some(build => build.toolchain === 'dotnet'),
      // A Rust part whose build makes files (make: true, release/plan.mjs) needs uv set up.
      make: builds.some(build => build.make === true),
    };
  }
  return {chosen, skipped, runners};
}
// A message on one line, its line breaks spaces.
export const oneLine = text => String(text).replace(/\s*[\r\n]+\s*/g, ' ');
export const attestation = (plan, member, release) => `${marker} ${JSON.stringify({repo: member.repo, commit: member.commit, tag: member.tag, fingerprint: release.fingerprint, parts: release.parts.map(part => part.id), plan: plan.id, ...(release.inputs ? {inputs: release.inputs} : {})})}`;

// Each member's release, read in its checkout under root, one at a time (the suites read the
// working directory).
export function readReleases(members, root = '.') {
  const from = process.cwd(), named = process.env.CI_REPOSITORY;
  try {
    return members.map(member => {
      try {
        process.chdir(memberDir(path.resolve(from, root), member.repo));
        process.env.CI_REPOSITORY = member.repo;
        return {member, release: memberRelease(member)};
      }
      catch (error) { return {member, release: {skip: `its release can't be read: ${error.message}`}}; }
      finally { process.chdir(from); }
    });
  } finally {
    if (named === undefined) delete process.env.CI_REPOSITORY; else process.env.CI_REPOSITORY = named;
  }
}

// ---- the build jobs ----

// Go reaches our libraries' predicted versions through anvil's module proxy, then the runner's
// shared module cache read as a proxy, then the home proxy and git: every module lands in a
// module cache of this job's own, so a predicted version never enters the shared one. GONOPROXY
// takes our modules back from GOPRIVATE, which would send them to git directly; GOPRIVATE still
// keeps them off the checksum database, and each go.sum records what anvil's versions hash to.
export function goProxy({plan, token, shared, home = 'https://artifacts.home.romaine.life/go/go'}) {
  const homes = String(home).split(/[,|]/).map(entry => entry.trim()).filter(entry => entry && !['direct', 'off'].includes(entry));
  return [`${anvil.replace('https://', `https://x:${encodeURIComponent(token)}@`)}/goproxy/${encodeURIComponent(plan)}`, ...(shared ? [pathToFileURL(path.join(shared, 'cache', 'download')).href] : []), ...homes, 'direct'].join('|');
}

// The runner's artifact and cache service credentials: only the loop keeps a build's files, after
// the build, so no app's build-time code can reach another app's artifacts.
export const runnerServices = ['ACTIONS_RUNTIME_TOKEN', 'ACTIONS_RESULTS_URL', 'ACTIONS_RUNTIME_URL', 'ACTIONS_CACHE_URL'];
// The environment of one part's build: the release suite's build job's step env, the run's own
// names given as the member's, the module proxies above, and cargo's home of the job's own with
// git sending each taken crate to its plan repository (routes, cargoRoutes), without the runner's
// services.
export function buildEnvironment({env, member, part, dir, token, plan, gomodcache, cargoHome, routes = []}) {
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => !runnerServices.includes(name)));
  return {...kept,
    ...(cargoHome ? {CARGO_HOME: cargoHome} : {}),
    ...(routes.length ? {CARGO_NET_GIT_FETCH_WITH_CLI: 'true', ...addGitConfig(kept, routes)} : {}),
    VERSION: member.tag, RELEASE_TOOLCHAIN: part.toolchain, RELEASE_PART: part.id, RELEASE_TARGET: part.target || '',
    RELEASE_FEATURES: part.features || '', RELEASE_NO_DEFAULT: String(part.noDefault ?? false),
    DEPENDENCY_TOKEN: token, PRIVATE_GO_TOKEN: token, PRIVATE_GIT_TOKEN: token, FORGEJO_PACKAGES_TOKEN: token,
    GITHUB_REPOSITORY: member.repo, CI_REPOSITORY: member.repo, GITHUB_SHA: member.commit, SOURCE_SHA: member.commit,
    GITHUB_SERVER_URL: env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life', GITHUB_WORKSPACE: dir, CI_TOPICS: JSON.stringify(member.topics),
    GOPROXY: goProxy({plan, token, shared: env.GOMODCACHE, home: env.GOPROXY}), GONOPROXY: 'anvil.invalid', GOMODCACHE: gomodcache};
}

// Every build of a runner's list, member by member, each part's dist/ kept as its artifact the
// moment it is built. A build that fails fails the job once the rest are done: the members that
// built are still kept, and only the job's success says a member's every part is.
export async function buildAll({plan, builds, root = '.', env = process.env, token, run = runBuild, keep, log = console.log}) {
  const scratch = env.RUNNER_TEMP || path.resolve(root, workspaceDir);
  const gomodcache = path.join(scratch, 'prebuild-gomodcache');
  const members = [...new Set(builds.map(build => build.repo))].map(repo => plan.members.find(entry => entry.repo === repo));
  const held = new Map(takenCrates(plan, members).map(entry => [entry.repo.toLowerCase(), path.resolve(planRepoDir(root, entry.repo))]));
  // Cargo's home is the job's own only while the plan holds a crate at a predicted tag, which
  // mustn't enter the runner's shared caches; any other plan builds with the runner's, as a
  // release build does.
  const cargoHome = held.size ? privateCargoHome(path.join(scratch, 'prebuild-cargo'), env) : undefined;
  const failures = [];
  try {
    for (const build of builds) {
      const member = plan.members.find(entry => entry.repo === build.repo), dir = path.resolve(memberDir(root, build.repo)), started = Date.now();
      try {
        const routes = held.size ? cargoRoutes(checkoutSources(dir), held) : [];
        await run(dir, buildEnvironment({env, member, part: build, dir, token: await token(), plan: plan.id, gomodcache, cargoHome, routes}));
        const id = await keep(artifactName(build.repo, build.id), path.join(dir, 'dist'));
        log(`${build.repo} ${build.id}: built and kept as ${artifactName(build.repo, build.id)} (${id}) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      } catch (error) {
        log(`::error::${build.repo} ${build.id}: ${error.message}`);
        failures.push(`${build.repo} ${build.id}`);
      }
    }
  } finally {
    if (fs.existsSync(gomodcache)) spawnSync('go', ['clean', '-modcache'], {env: {...env, GOMODCACHE: gomodcache}, stdio: 'inherit'});
    fs.rmSync(gomodcache, {recursive: true, force: true});
    if (cargoHome) fs.rmSync(cargoHome, {recursive: true, force: true});
  }
  if (failures.length) throw new Error(`these builds failed: ${failures.join(', ')}`);
}
// Cargo's home for the job alone at dir, made empty: its git and registry caches are the job's,
// so a crate's predicted tag never enters the runner's shared ones. It reads the registry as the
// runner's home does (home-cache's config.toml, the home mirror in crates.io's place).
export function privateCargoHome(dir, env = process.env) {
  fs.rmSync(dir, {recursive: true, force: true});
  fs.mkdirSync(dir, {recursive: true});
  const shared = path.join(env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'config.toml');
  if (fs.existsSync(shared)) fs.copyFileSync(shared, path.join(dir, 'config.toml'));
  return dir;
}
// One part's build: the release suite's build.mjs in the member's checkout, its own process.
export function runBuild(dir, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(suites, 'release', 'build.mjs')], {cwd: dir, env, stdio: 'inherit'});
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`build.mjs exited ${code}`)));
  });
}

// The job's read token, made again before it is an hour old (actions/forgejo-token's lasts one).
export function readToken({mint = () => jobToken(audiences.read), now = Date.now, life = 40 * 60e3} = {}) {
  let held, at = 0;
  return async () => {
    if (!held || now() - at > life) { held = await mint(); at = now(); console.log(`::add-mask::${held}`); }
    return held;
  };
}

function cloneURL(server, token) {
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {url: repo => `${server}/${repo}.git`, env: {...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${server}/.extraheader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`}};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, platform] = process.argv.slice(2);
  if (['prepare', 'build'].includes(command) && !platforms[platform]) throw new Error(`group.mjs ${command} linux|windows`);
  const server = (process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');
  const token = process.env.TOKEN;
  if (!token) throw new Error('the plan and the members are read with the job\'s read token (actions/forgejo-token): TOKEN');
  const input = parseInput(process.env.PLAN ?? '');
  const plan = parsePlan(await fetchPlan(input, {token}), input, {repository: process.env.GITHUB_REPOSITORY, sha: process.env.GITHUB_SHA});
  const {url, env} = cloneURL(server, token);
  if (command === 'plan') {
    if (!/^[1-9]\d*$/.test(process.env.PR || '')) throw new Error(`pr ${JSON.stringify(process.env.PR)} isn't a pull request number`);
    const members = prebuilt(plan);
    console.log(`plan ${plan.id} for ${plan.repo} pull request ${process.env.PR} at ${plan.head.slice(0, 12)}: ${members.length} of ${plan.members.length} members build ahead`);
    await recreateAll(members, {url, env});
    // The library's landing commit, which its Rust users' planned locks record, checked too.
    if (plan.library) await planRepo(plan.library, path.join(workspaceDir, '.plans', 'library-check.git'), {url: url(plan.repo), env, head: plan.head, shallow: true});
    const {chosen, skipped, runners} = assign(readReleases(members));
    // On one line each: only the attestation lines below may start a line of this log, which the
    // release run reads as proof (prior-build.mjs findAnvil), and a reason may quote a member's file.
    for (const {repo, why} of skipped) console.log(`${repo}: builds after landing: ${oneLine(why)}`);
    for (const {member, release} of chosen) console.log(attestation(plan, member, release));
    output('suite-sha', suiteCommit());
    for (const [name, runner] of Object.entries(runners)) {
      output(`${name}-builds`, JSON.stringify(runner.builds));
      output(`${name}-go`, runner.go);
      output(`${name}-rust`, runner.rust);
      output(`${name}-rust-targets`, runner.rustTargets);
      output(`${name}-dotnet`, runner.dotnet);
      output(`${name}-make`, runner.make);
    }
  } else {
    const builds = JSON.parse(process.env.BUILDS || '[]');
    const members = [...new Set(builds.map(build => build.repo))].map(repo => {
      const member = plan.members.find(entry => entry.repo === repo && entry.prebuild);
      if (!member) throw new Error(`${repo} builds here but isn't a prebuilt member of plan ${plan.id}`);
      return member;
    });
    if (command === 'prepare') {
      await recreateAll(members, {url, env});
      await planRepos(takenCrates(plan, members), {url, env, head: plan.head});
    } else if (command === 'build') {
      const client = artifactClient();
      await buildAll({plan, builds, token: readToken(), keep: (name, dir) => client.upload(name, zipFolder(dir), retentionDays)});
    } else throw new Error('group.mjs plan | prepare <platform> | build <platform>');
  }
}
