// The rust half of a library's group test (default/group.yml; ATT-55, RLMQ-6): a Cargo library's
// change tested with every Rust repository that uses it, before it lands. anvil reads the group
// from its graph (a version 3 group, go/group.mjs parseGroup), whose Cargo entries are nodes
// `<host>/<owner>/<repo>#<package>`. Each member's Cargo workspace is built with every group
// node of another repository in place of the git dependency its Cargo.lock records: the library
// at the tested commit, and every other member at its tested commit, as the Go workspace does.
// The swap is a `[patch."<url>"]` table in a file passed with `--config`, keyed by the URL exactly
// as the member's Cargo.lock spells it, so it always matches the member's own dependency. Then
// cargo fetch re-resolves only the patched entries, and clippy and test run over the workspace
// packages whose dependencies reach a patched package. Each member is tested where its own pull
// request's rust suite would test it (inputs.mjs testJobs).
//
// group.mjs prepare <platform> fetch the libraries' and members' repositories at their commits,
//                              write each member workspace's patch file, and output go: the
//                              go.mod whose Go a member's Rust build needs ('' for none)
// group.mjs services           start the Linux members' test services
// group.mjs test <platform>    fetch, select, lint and test, then print the ANVIL_GROUP_V1 line
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import TOML from '@iarna/toml';
import {config} from '../config.mjs';
import {testJobs} from '../inputs.mjs';
import {rustBuildsGo, rustMakes} from '../layout.mjs';
import {output} from '../lib.mjs';
import {startServices} from '../services.mjs';
import {cargoNode, cloneRepositories, fetchAccess, fetches, kindOf, libraries, parseGroup, platforms, renderWork, resultLine, workspaceDir} from '../go/group.mjs';
import {parseGoMod} from '../go/modules.mjs';
import {goBuildEnvironment, makeTools, rustEnvironment} from './environment.mjs';
import {gbaFolders} from './gba.mjs';

const cargo = entry => kindOf(entry) === 'cargo';

// Where each member is tested: as its own pull request's rust suite would test it, from its topics
// (rust-test-linux, rust-test-windows; Linux alone without them, and Linux when it has test
// services, which start there). A repository without the rust suite runs no Rust tests of its own,
// so none here, nor one whose entries in the group are all Go ones. A member's modules here are its
// Cargo ones, and its roots the Cargo workspaces holding them.
export function planRust(group) {
  const members = group.members.map(entry => {
    const member = {...entry, modules: entry.modules.filter(cargo)};
    member.roots = [...new Set(member.modules.map(module => module.root))].sort();
    if (!member.modules.length) return {...member, linux: false, windows: false, services: {}, skip: 'no Cargo crate in the group'};
    const cfg = config(member.repo, member.topics, {files: [], read: () => null});
    if (!cfg.suites?.includes('rust')) return {...member, linux: false, windows: false, services: {}, skip: 'not in the rust suite (no ci-rust topic)'};
    const jobs = testJobs('rust', cfg, () => true);
    return {...member, linux: jobs.linux || jobs.services, windows: jobs.windows, services: jobs.services ? {...cfg.service} : {}};
  });
  const on = platform => {
    const tested = members.filter(member => member[platform]);
    return {members: tested.map(member => member.repo), services: platform === 'linux' ? Object.assign({}, ...tested.map(member => member.services)) : {}};
  };
  return {members, linux: on('linux'), windows: on('windows')};
}

// A git URL's repository, as a node names it: host and path, lowercased, with no scheme, user,
// port, `.git` or trailing slash. A lock's `https://forgejo.romaine.life/ordos/logline.git`
// and `ssh://git@forgejo.romaine.life/ordos/logline` are both
// forgejo.romaine.life/ordos/logline.
export function repoOf(url) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const route = decodeURIComponent(parsed.pathname).replace(/\/+$/, '').replace(/\.git$/, '').replace(/^\/+/, '');
  return `${parsed.hostname}/${route}`.toLowerCase();
}
// Cargo's own name for a git source, by which it matches a patch to a dependency (its
// CanonicalUrl): no trailing slash or `.git`, and GitHub's lowercased. Two spellings Cargo takes
// for one source are one table in the patch file.
export function cargoCanonical(url) {
  let text = url.replace(/\/+$/, '').replace(/\.git$/, '');
  if (/^[a-z+]+:\/\/(?:[^@/]*@)?github\.com\//i.test(text)) text = text.toLowerCase();
  return text;
}

// The git sources a Cargo.lock records: each package from git, with the URL as the lock spells it
// (its `git+` prefix, query and commit fragment cut) and the repository that URL names.
export function lockSources(text) {
  let lock;
  try { lock = TOML.parse(text); } catch (error) { throw new Error(`Cargo.lock isn't TOML: ${error.message}`); }
  return (lock.package || []).filter(pkg => typeof pkg.source === 'string' && pkg.source.startsWith('git+')).map(pkg => {
    const url = pkg.source.slice(4).replace(/[?#].*$/, '');
    return {name: pkg.name, url, repo: repoOf(url)};
  });
}

// A node's repository and package: forgejo.romaine.life/ordos/logline#logline.
export function nodeParts(key) {
  const match = key.match(cargoNode);
  if (!match) throw new Error(`${key} isn't a Cargo node`);
  return {repo: match[1].toLowerCase(), package: match[2]};
}

// TOML's basic string, which JSON's escapes are a subset of.
const quote = text => JSON.stringify(text);
// A member workspace's patch file, from its Cargo.lock and the group's nodes ({key, repo, dir}, dir
// absolute; repo the owner/name it is cloned from): one `[patch."<url>"]` table per URL the lock
// spells a node's repository with, copied verbatim, holding `<package> = { path = "<dir>" }` for
// every group node in that repository. The member's own nodes are its workspace's, so none of them.
// Returns the text ('' when the lock names no node's repository) and the patched nodes.
export function patchFile(lock, nodes, member) {
  const sources = lockSources(lock), tables = new Map(), patched = new Map();
  for (const node of nodes) {
    if (node.repo === member) continue;
    const {repo, package: name} = nodeParts(node.key);
    for (const source of sources.filter(source => source.repo === repo)) {
      const canonical = cargoCanonical(source.url);
      if (!tables.has(canonical)) tables.set(canonical, {url: source.url, entries: new Map()});
      tables.get(canonical).entries.set(name, node.dir);
      patched.set(node.key, node);
    }
  }
  const text = [...tables.values()].sort((a, b) => a.url.localeCompare(b.url)).map(({url, entries}) =>
    `[patch.${quote(url)}]\n${[...entries].sort(([a], [b]) => a.localeCompare(b)).map(([name, dir]) => `${name} = { path = ${quote(dir.split(path.sep).join('/'))} }\n`).join('')}`).join('\n');
  return {text, nodes: [...patched.values()]};
}

// Where a repository is checked out: the tested pull request's is the job's checkout, root; any
// other is cloned under <clones>/_group/<owner>/<name> (go/group.mjs cloneRepositories). The clones
// sit outside the checkout: cargo takes the nearest Cargo.toml above a package with a [workspace]
// as its workspace, so a member that is a lone package (tuimail), cloned inside a library checkout
// that is a workspace (logline), would be read as a stray member of the library's workspace.
export const defaultClones = (env = process.env) => path.join(env.RUNNER_TEMP || os.tmpdir(), 'rust-group');
const checkout = (group, repo, root, clones) => path.resolve(repo === group.repo ? root : path.join(clones, workspaceDir, ...repo.split('/')));

// The Cargo nodes a platform's members build against, each in the folder it is checked out in:
// the libraries', then every tested member's.
export function rustNodes(group, plan, platform, root = '.', clones = defaultClones()) {
  return [
    ...libraries(group).filter(cargo).map(library => ({key: library.module, repo: library.repo, dir: path.join(checkout(group, library.repo, root, clones), library.dir)})),
    ...plan.members.filter(member => member[platform]).flatMap(member => member.modules.map(module => ({key: module.path, repo: member.repo, dir: path.join(checkout(group, member.repo, root, clones), module.dir)}))),
  ];
}

// The Cargo workspaces a platform tests, one per member root: its folder, and its patch file's.
export function workspaces(group, plan, platform, root = '.', clones = defaultClones()) {
  return plan.members.filter(member => member[platform]).flatMap(member => member.roots.map(folder => ({
    repo: member.repo, root: folder, dir: path.join(checkout(group, member.repo, root, clones), folder),
    patch: path.resolve(root, workspaceDir, `patch-${[...member.repo.split('/'), ...(folder ? folder.split('/') : [])].join('.')}.toml`),
  })));
}

// A GBA crate (rust/gba.mjs) builds for the console alone; its own pull request lints it in its
// folder and runs no host tests, so the group leaves it out, as rust/test.mjs does.
function gba(dir) {
  const file = path.join(dir, '.cargo', 'config.toml');
  return gbaFolders(fs.existsSync(file) ? ['.cargo/config.toml'] : [], () => fs.readFileSync(file, 'utf8')).includes('.');
}

// The go.mod whose Go the job installs (actions/setup-go) when a patched workspace's build runs
// Go (layout.mjs rustBuildsGo: ordos builds its Go roles into its executable): the first such
// workspace's, by the order the workspaces are tested; '' when none does. Another one naming a
// newer Go fetches it through go.mod's toolchain line, as go does anywhere.
// Whether a patched workspace's build makes files with uv, zig and cargo-zigbuild (layout.mjs
// rustMakes: ordos), so the job sets up uv; the test puts zig and cargo-zigbuild on PATH itself.
export const makes = written => written.some(workspace => rustMakes(manifestOf(workspace.dir)));

export function goFile(written) {
  for (const workspace of written) {
    const read = file => { const full = path.join(workspace.dir, file); return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null; };
    if (rustBuildsGo(read('Cargo.toml'), read)) return path.join(workspace.dir, 'go.mod');
  }
  return '';
}

// A workspace whose Rust build runs Go (ordos, whose build.rs builds every Go role as one archive)
// builds the group's Go modules too: a change to a Go component is ordos's change as much as a
// crate's is. Its go.work, which GOWORK names when cargo runs there, uses the workspace's own
// module and every Go module of the group its go.mod requires (it lists every module its build
// takes, indirect ones included), each at its tested commit: a library at the head, a member at
// its default branch, as go/group.mjs's workspace has them.
export const goWorkFile = (workspace, root = '.') => path.resolve(root, workspaceDir, `go-${path.basename(workspace.patch, '.toml').slice('patch-'.length)}.work`);

// The group's Go modules, each {path, repo, sha, dir}, dir where it is checked out: the libraries'
// and every member's Go entries, whether or not the member is tested here.
export function goModules(group, root = '.', clones = defaultClones()) {
  const found = new Map();
  for (const library of libraries(group).filter(entry => !cargo(entry))) found.set(library.module, {path: library.module, repo: library.repo, sha: library.sha, dir: path.join(checkout(group, library.repo, root, clones), library.dir)});
  for (const member of group.members) for (const module of member.modules.filter(entry => !cargo(entry))) {
    if (!found.has(module.path)) found.set(module.path, {path: module.path, repo: member.repo, sha: member.sha, dir: path.join(checkout(group, member.repo, root, clones), module.dir)});
  }
  return [...found.values()];
}

// The group's Go modules a Go-building workspace's go.mod requires, by its text.
export function goTaken(goMod, modules) {
  const required = new Set(parseGoMod(goMod).requires);
  return modules.filter(module => required.has(module.path));
}

// A Go-building workspace's go.work: its own module and those it takes, each by its absolute folder.
export function goWork(workspace, goMod, taken) {
  const read = dir => fs.readFileSync(path.join(dir, 'go.mod'), 'utf8');
  return renderWork([{dir: workspace.dir, goMod}, ...taken.map(module => ({dir: module.dir, goMod: read(module.dir)}))]);
}

const manifestOf = dir => { const file = path.join(dir, 'Cargo.toml'); return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null; };
const readIn = dir => file => { const full = path.join(dir, file); return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null; };

export async function prepare(group, plan, platform, {root = '.', clones = defaultClones(), url, env} = {}) {
  const repos = fetches(group, plan, platform, 'cargo');
  await cloneRepositories(repos, {root: clones, url, env});
  // The Go-building workspaces' Go modules, cloned beside the rest.
  const goBuilding = workspaces(group, plan, platform, root, clones).filter(workspace => !gba(workspace.dir) && rustBuildsGo(manifestOf(workspace.dir), readIn(workspace.dir)));
  const goTakes = new Map();
  for (const workspace of goBuilding) goTakes.set(workspace.patch, goTaken(fs.readFileSync(path.join(workspace.dir, 'go.mod'), 'utf8'), goModules(group, root, clones)));
  const cloned = new Set([group.repo, ...repos.map(entry => entry.repo)]), more = new Map();
  for (const taken of goTakes.values()) for (const module of taken) if (!cloned.has(module.repo) && !more.has(module.repo)) more.set(module.repo, module.sha);
  if (more.size) await cloneRepositories([...more].map(([repo, sha]) => ({repo, sha})), {root: clones, url, env});
  const nodes = rustNodes(group, plan, platform, root, clones);
  fs.mkdirSync(path.join(root, workspaceDir), {recursive: true});
  const written = [];
  for (const workspace of workspaces(group, plan, platform, root, clones)) {
    const where = `${workspace.repo}${workspace.root ? ` ${workspace.root}` : ''}`;
    if (gba(workspace.dir)) { console.log(`${where}: a GBA crate, built for the console alone; left out`); continue; }
    const lock = path.join(workspace.dir, 'Cargo.lock');
    if (!fs.existsSync(lock)) throw new Error(`${where}: no Cargo.lock in ${workspace.dir}, whose spelling of each dependency the patch copies`);
    const {text, nodes: patched} = patchFile(fs.readFileSync(lock, 'utf8'), nodes, workspace.repo);
    const taken = goTakes.get(workspace.patch) || [];
    if (taken.length) {
      const work = goWork(workspace, fs.readFileSync(path.join(workspace.dir, 'go.mod'), 'utf8'), taken);
      fs.writeFileSync(goWorkFile(workspace, root), work);
      console.log(`${where}: its Rust build runs Go, with ${taken.map(module => module.path).join(', ')} from the group\n${work}`);
    }
    if (!text && !taken.length) { console.log(`${where}: its Cargo.lock names no repository in the group`); continue; }
    // An empty patch file still marks the workspace as one the test builds; cargo reads it as no settings.
    fs.writeFileSync(workspace.patch, text);
    written.push(workspace);
    if (text) console.log(`${where}: ${patched.map(node => node.key).join(', ')}\n${text}`);
  }
  console.log(`${platform}: ${written.length} Cargo workspaces patched (${repos.length} repositories fetched)`);
  return written;
}

// The workspace packages to test: each whose dependencies of any kind (normal, build, dev), at any
// depth, reach a patched package, from cargo metadata's resolve. patched are the patched crates'
// folders. Each as {id, name}, sorted by name; id is a package spec cargo's -p takes. A workspace
// whose Rust build runs Go with group modules in it (go) tests every package: which of them link
// the Go archive is its build script's business, which cargo metadata doesn't show.
export function selectPackages(metadata, patched, go = false) {
  if (go) {
    const names = new Map(metadata.packages.map(pkg => [pkg.id, pkg.name]));
    return metadata.workspace_members.map(id => ({id, name: names.get(id)})).sort((a, b) => a.name.localeCompare(b.name));
  }
  const same = dir => process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  const dirs = new Set(patched.map(same));
  const targets = new Set(metadata.packages.filter(pkg => pkg.source == null && dirs.has(same(path.dirname(pkg.manifest_path)))).map(pkg => pkg.id));
  // Every package whose dependency closure holds a patched one: walked back from the patched
  // packages over each package's dependents, so a cycle (a dev-dependency on a test kit that
  // depends back on the package) hides nothing that reaches the change.
  const dependents = new Map();
  for (const node of metadata.resolve?.nodes || []) {
    for (const dep of node.deps || []) {
      if (!dependents.has(dep.pkg)) dependents.set(dep.pkg, []);
      dependents.get(dep.pkg).push(node.id);
    }
  }
  const reaching = new Set(), queue = [...targets];
  while (queue.length) {
    for (const up of dependents.get(queue.shift()) || []) {
      if (!reaching.has(up)) { reaching.add(up); queue.push(up); }
    }
  }
  const names = new Map(metadata.packages.map(pkg => [pkg.id, pkg.name]));
  return metadata.workspace_members.filter(id => !targets.has(id) && reaching.has(id)).map(id => ({id, name: names.get(id)})).sort((a, b) => a.name.localeCompare(b.name));
}

// Each member's result on a platform: skip where it isn't tested or nothing it builds uses the
// change here; fail with what failed; else pass.
export function results(plan, platform, selected, failed) {
  return Object.fromEntries(plan.members.map(member => {
    const packages = member[platform] ? selected.get(member.repo) || [] : [];
    const bad = [...new Set(failed.get(member.repo) || [])].sort();
    if (!packages.length && !bad.length) return [member.repo, {result: 'skip', failed: []}];
    return [member.repo, {result: bad.length ? 'fail' : 'pass', failed: bad}];
  }));
}

function cargoRun(args, {cwd, env, capture = false}) {
  console.log(`$ cargo ${args.join(' ')}`);
  const result = spawnSync('cargo', args, {cwd, env, encoding: capture ? 'utf8' : undefined, maxBuffer: 1 << 30, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit'});
  if (result.error) throw result.error;
  return result;
}

// Every go.mod a go.work uses, by its use lines, as one text: what decides how Go fetches.
function goModsOf(work) {
  const dirs = [...fs.readFileSync(work, 'utf8').matchAll(/^\t(.+)$/gm)].map(match => match[1]);
  return dirs.map(dir => fs.readFileSync(path.join(path.resolve(path.dirname(work), dir), 'go.mod'), 'utf8')).join('\n');
}

// A workspace's patch, also put in its own .cargo/config.toml (ORD-48): `--config` reaches only the
// cargo the test runs, while a cargo the build itself starts (ordos's build script runs
// `cargo metadata --locked --offline`; a test that builds a second workspace) reads the config files
// above its folder, and without the patch it resolves the members' old mains. The checkout is the
// job's own, so the file goes with it. A config that already patches is left alone and said so:
// a second table of one URL is a TOML error.
export function patchIntoConfig(dir, text, log = console.log) {
  if (!text.trim()) return false;
  const file = path.join(dir, '.cargo', 'config.toml');
  const had = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (/^\s*\[patch[.\]]/m.test(had)) { log(`${file} patches already, so only --config carries the group's patch`); return false; }
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, `${had}${had && !had.endsWith('\n') ? '\n' : ''}\n# The group test's patch (rust/group.mjs patchIntoConfig), for every cargo under this folder.\n${text}`);
  return true;
}

// jobs is cargo's -j: 4 in the job, as every suite job builds.
export async function test(group, plan, platform, {root = '.', clones = defaultClones(), jobs = 4} = {}) {
  const all = workspaces(group, plan, platform, root, clones).filter(workspace => fs.existsSync(workspace.patch));
  rustEnvironment(process.env.PRIVATE_GIT_TOKEN, all.map(workspace => fs.readFileSync(path.join(workspace.dir, 'Cargo.lock'), 'utf8')).join('\n'));
  const shared = {...process.env, CARGO_BUILD_JOBS: String(jobs), CARGO_TARGET_DIR: path.resolve(root, workspaceDir, `target-${platform}`)};
  if (makes(all)) await makeTools(shared);
  const nodes = rustNodes(group, plan, platform, root, clones);
  const selected = new Map(), failed = new Map();
  const add = (map, repo, items) => { if (!map.has(repo)) map.set(repo, []); map.get(repo).push(...items); };
  for (const workspace of all) {
    const where = `${workspace.repo}${workspace.root ? ` ${workspace.root}` : ''}`, cwd = workspace.dir, patch = ['--config', workspace.patch];
    // A Go-building workspace reaches our Go modules however the group reaches it; with Go modules
    // of the group in it, its go.work (prepare), which GOWORK names, and whose modules'
    // requirements decide how Go fetches.
    const work = goWorkFile(workspace, root), go = fs.existsSync(work), token = process.env.PRIVATE_GO_TOKEN || process.env.PRIVATE_GIT_TOKEN;
    const buildsGo = go || rustBuildsGo(manifestOf(cwd), readIn(cwd));
    const env = !buildsGo ? shared : go ? {...shared, GOWORK: work, ...goBuildEnvironment(goModsOf(work), token, shared)}
      : {...shared, ...goBuildEnvironment(fs.readFileSync(path.join(cwd, 'go.mod'), 'utf8'), token, shared)};
    const {nodes: patched} = patchFile(fs.readFileSync(path.join(cwd, 'Cargo.lock'), 'utf8'), nodes, workspace.repo);
    patchIntoConfig(cwd, fs.readFileSync(workspace.patch, 'utf8'));
    console.log(`== ${where}: cargo fetch with the group in place (rewrites only the patched entries of its Cargo.lock)`);
    if (cargoRun(['fetch', ...patch], {cwd, env}).status !== 0) { add(failed, workspace.repo, [`${workspace.root || '.'}: cargo fetch`]); continue; }
    const listed = cargoRun(['metadata', '--format-version', '1', '--locked', ...patch], {cwd, env, capture: true});
    if (listed.status !== 0) { add(failed, workspace.repo, [`${workspace.root || '.'}: cargo metadata`]); continue; }
    const packages = selectPackages(JSON.parse(listed.stdout), patched.map(node => node.dir), go);
    console.log(`${where}: ${packages.length ? `${packages.length} packages: ${packages.map(pkg => pkg.name).join(' ')}` : 'no package builds the change'}`);
    if (!packages.length) continue;
    add(selected, workspace.repo, packages.map(pkg => pkg.name));
    const specs = packages.flatMap(pkg => ['-p', pkg.id]), names = packages.map(pkg => pkg.name);
    if (cargoRun(['clippy', '-j', String(jobs), '--locked', ...patch, ...specs, '--all-targets', '--', '-D', 'warnings'], {cwd, env}).status !== 0) add(failed, workspace.repo, names.map(name => `${name} (clippy)`));
    if (cargoRun(['test', '-j', String(jobs), '--locked', ...patch, ...specs], {cwd, env}).status !== 0) add(failed, workspace.repo, names.map(name => `${name} (test)`));
  }
  const outcome = results(plan, platform, selected, failed);
  console.log(`== ${platform} results`);
  for (const member of plan.members.filter(member => member[platform])) {
    const {result, failed: bad} = outcome[member.repo];
    console.log(`${result.padEnd(4)}  ${member.repo}${bad.length ? `: ${bad.join(' ')}` : ''}`);
  }
  console.log(resultLine(platform, outcome));
  return outcome;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, platform] = process.argv.slice(2);
  if (['prepare', 'test'].includes(command) && !platforms.includes(platform)) throw new Error(`group.mjs ${command} linux|windows`);
  const group = parseGroup(process.env.GROUP ?? '');
  const plan = planRust(group);
  if (command === 'prepare') {
    const written = await prepare(group, plan, platform, fetchAccess());
    output('go', goFile(written));
    output('make', makes(written));
  }
  else if (command === 'services') await startServices(plan.linux.services);
  else if (command === 'test') {
    const members = await test(group, plan, platform);
    if (Object.values(members).some(member => member.result === 'fail')) process.exitCode = 1;
  } else throw new Error('group.mjs prepare <platform> | services | test <platform>');
}
