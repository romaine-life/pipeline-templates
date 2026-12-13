// A repository's CI is its Forgejo topics (PIPT-12): its `ci-` topics are its suites, which
// the Forgejo patch runs, and its setting topics select what they do. A suite reads them from
// Forgejo's API when it runs, never from the pull request's checkout, so a change can't alter
// its own gate, and never from the list that sets them (PIPT-78). The suite action reads them
// once per job into CI_TOPICS; pull-request check reads them the same way before it runs the checks.
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {request} from './lib.mjs';
import {serviceImages, testToolDefs} from './conventions.mjs';

const testTools = ['go', 'rust', 'cmake', 'dotnet', 'python', 'android'];
export const releaseToolchains = ['go', 'rust', 'npm', 'python', 'dotnet', 'cmake', 'powershell', 'android', 'c'];
export const rustBuilds = {
  'windows-amd64': 'x86_64-pc-windows-msvc', 'windows-arm64': 'aarch64-pc-windows-msvc',
  'linux-amd64': 'x86_64-unknown-linux-gnu', 'linux-arm64': 'aarch64-unknown-linux-gnu',
  // A Game Boy Advance ROM, built with agb (rust/gba.mjs).
  gba: 'thumbv4t-none-eabi',
  // WebAssembly for a page: the crate's cdylib as one .wasm module (rust/build.mjs).
  wasm: 'wasm32-unknown-unknown',
};
const lints = ['typos', 'machete', 'audit'];
export const serviceNames = Object.keys(serviceImages);
export const testToolNames = Object.keys(testToolDefs);

// Every topic the suites read: with nas and the applier- topics below, every topic
// infra-bootstrap's list sets besides `ci-` (tofu/forgejo-repositories.tf).
// no-take-up is read by the npm take-ups (packages.mjs) and by merge-queue, which writes no Go
// bump onto its default branch (MQ-8); the suites dispatch no Go take-up of their own.
// anvil-cargo is read by merge-queue alone: only in a repository carrying it are its crates
// nodes of anvil's graph, group-tested with their Rust users and bumped by tag (ATT-55). A
// repository without it is read as Go modules only, as before Cargo support.
// anvil-sets has a repository's pull requests read for sets (MQ-13): merge-queue reads their
// dependency links, and the go and rust suites' scope jobs read their companions (companions.mjs).
// A repository without it makes no such read: each pull request is tested and lands alone.
export const setsTopic = 'anvil-sets';
export const settingTopics = [
  ...testTools.flatMap(tool => [`${tool}-test-linux`, `${tool}-test-windows`]),
  // c-test-linux: a C program that runs on Linux (resolve, below); with c-test-windows, on both.
  'c-test-linux', 'c-test-windows',
  // c-release-linux: a C release built on Linux too (release/plan.mjs), for a toolchain piece CI
  // runs on both (romaine-life/ammon).
  'c-release-linux',
  'go-race', 'go-cargo', ...lints.map(lint => `rust-${lint}`), 'windows-powershell',
  ...serviceNames.map(name => `service-${name}`),
  ...testToolNames.map(name => `test-tool-${name}`),
  'cluster-image', 'web-image', 'web-static', 'web-history',
  'release-source', 'release-module', ...releaseToolchains.map(kind => `release-${kind}`),
  'version-from-manifest', 'version-four-part', 'app',
  ...Object.keys(rustBuilds).map(platform => `rust-build-${platform}`),
  'release-external', 'release-tofu-provider', 'release-artifact-keeper', 'no-take-up', 'anvil-cargo', setsTopic,
];
const known = new Set(settingTopics);
// What applies a repository where it runs, which strip-owner waits for before a merge is
// delivered (agent-tools): `nas` is homesvc on the NAS applying the merged default branch there
// (ordos/homesvc, AHT-177); `applier-<service>.<where>` is another service that applies
// it and reports so on ntfy's activity topic as the source <service>/<where> (avatar-pack's is
// applier-avatars.home, home's avatars service loading each of its releases, AVATARS-6). homesvc
// reads nas itself, so a repository it applies says nas, never applier-homesvc.nas. The suites
// read neither; they are setting topics so that infra-bootstrap's list sets them.
export const applierTopic = /^applier-([a-z0-9][a-z0-9-]*)\.([a-z0-9][a-z0-9-]*)$/;
export const isApplyTopic = topic => topic === 'nas' || applierTopic.test(topic);
export const isSettingTopic = topic => known.has(topic) || isApplyTopic(topic);
// What Forgejo accepts as a topic.
export const validTopic = topic => typeof topic === 'string' && /^[a-z0-9][-.a-z0-9]*$/.test(topic) && topic.length <= 35;

// The settings the suites read, from a repository's suites and the topics it carries:
// a topic turns its setting on; without it the setting is off (tests run on Linux only).
// What an image, its registry sign-in and a Static Web App are called follows from the
// repository's name (PIPT-30).
export function resolve(entry, topics, repo = 'owner/repo') {
  const name = repo.split('/')[1];
  const on = new Set(topics.filter(topic => known.has(topic)));
  const cfg = structuredClone(entry);
  delete cfg.topics;
  const section = name => (cfg[name] ??= {});
  for (const tool of testTools) {
    const linux = on.has(`${tool}-test-linux`), windows = on.has(`${tool}-test-windows`);
    if (linux || windows) section(tool).platforms = [...(linux || !windows ? ['ubuntu-latest'] : []), ...(windows ? ['windows-latest'] : [])];
  }
  // A C component is tested on Windows alone while Linux is paused (kb c-world-linux-paused,
  // Nelson 2026-12-12: nothing he runs uses the world on Linux yet). c-test-linux is for a C
  // program that runs on Linux: alone, one outside the world that only runs there (anvil, ORD-135);
  // with c-test-windows, one that runs on both (Ammon in the store pod, homesvc on the NAS).
  if (cfg.suites?.includes('c')) section('c').platforms = on.has('c-test-linux') ? (on.has('c-test-windows') ? ['ubuntu-latest', 'windows-latest'] : ['ubuntu-latest']) : ['windows-latest'];
  if (on.has('go-race')) section('go').race = ['./...'];
  // Go code whose tests run cargo (merge-queue's Cargo bumps): its test jobs set up the pinned Rust
  // toolchain (actions/rust-toolchain), as release-tofu-provider's set up tofu.
  if (on.has('go-cargo')) section('go').cargo = true;
  const rustLints = lints.filter(lint => on.has(`rust-${lint}`));
  if (rustLints.length) section('rust').lints = rustLints;
  if (on.has('windows-powershell')) section('powershell').windowsPowerShell = true;
  if (on.has('release-source')) section('docs').release = true;
  if (on.has('web-history')) section('web').history = true;
  // A cluster service builds and smoke-tests its own image only with cluster-image;
  // without it, it renders and pins what upstream publishes.
  if (cfg.suites?.includes('cluster-service') && !on.has('cluster-image')) Object.assign(section('cluster'), {build: false, smoke: false});
  if (on.has('cluster-image')) Object.assign(section('cluster'), {image: `forgejo.romaine.life/${repo}`});
  if (on.has('web-image')) section('web').image = `romainecr.azurecr.io/${name}`;
  // A service- topic starts that service for the tests, from the image every repository uses.
  for (const service of serviceNames) if (on.has(`service-${service}`)) section('service')[service] = serviceImages[service];
  // A test-tool- topic sets that tool up before the Rust tests on its platform (rust/tools.mjs),
  // and before a C component's tests there (c/test.mjs): ix/shell's runner of brush's cases judges
  // them against BASH_PATH's bash, as the Rust's did (ORD-859), and ix/entry's move tests put
  // IX_TEST_CONPTY's pair beside each build on Windows (ORD-854).
  const tools = testToolNames.filter(name => on.has(`test-tool-${name}`));
  if (tools.length) section('rust').testTools = tools;
  if (tools.length && cfg.suites?.includes('c')) section('c').testTools = tools;
  // A repository that releases and builds an image releases them together, under one version.
  if (cfg.suites?.includes('release') && (on.has('cluster-image') || on.has('web-image'))) section('release').image = on.has('cluster-image') ? 'cluster' : 'web';
  if (on.has('web-static')) Object.assign(section('web'), {staticApp: `${name}-app`, resourceGroup: `${name}-rg`});
  // A release part no suite builds is the repository's own .forgejo/workflows/build.yml: the
  // release dispatches it with the tag it reserved, and learns the part's files from what that
  // build uploads (complete-external.mjs), so nothing here names them (PIPT-42).
  if (on.has('release-external')) section('release').external = [{id: 'build', workflow: 'build.yml'}];
  if (on.has('release-module')) section('release').module = true;
  const toolchains = releaseToolchains.filter(kind => on.has(`release-${kind}`));
  if (toolchains.length) section('release').toolchains = toolchains;
  if (on.has('version-from-manifest')) section('release').fromManifest = true;
  if (on.has('version-four-part')) section('release').suffix = '.0';
  // An app's release goes to every home PC, where at-update installs it (release/deliver.mjs, AHT-231).
  if (on.has('app')) section('release').app = true;
  // An OpenTofu provider: its release packages its programs as tofu installs them and
  // publishes them to Artifact Keeper (release/tofu-provider.mjs).
  if (on.has('release-tofu-provider')) section('release').tofuProvider = true;
  // A toolchain piece its users pin (romaine-life/ammon, ORD-926): its release's programs go to
  // Artifact Keeper, an archive an OS, and the run prints the pin naming them (release/pinned.mjs).
  if (on.has('release-artifact-keeper')) section('release').artifactKeeper = true;
  // A C release built on Linux as well as Windows (release/plan.mjs).
  if (on.has('c-release-linux')) section('release').cLinux = true;
  // The topics choose the Rust targets; the repository's Cargo.toml gives their values (layout.mjs).
  const targets = Object.entries(rustBuilds).filter(([platform]) => on.has(`rust-build-${platform}`)).map(([, target]) => ({target}));
  if (targets.length) section('release').rustTargets = targets;
  cfg.topics = [...on].sort();
  return cfg;
}

// An OpenTofu provider's type, from its repository's name: terraform-provider-openproject is
// openproject (release/tofu-provider.mjs).
export function providerType(repository) {
  const repo = String(repository).split('/').pop(), match = repo.match(/^terraform-provider-([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  if (!match) throw new Error(`release-tofu-provider: ${repo} isn't named terraform-provider-<type>`);
  return match[1];
}

// The topics the running repository carries, as the suite action or pull-request check read them.
export function currentTopics(value = process.env.CI_TOPICS) {
  if (value === undefined) throw new Error("the repository's topics weren't read: the suite action sets CI_TOPICS from Forgejo's API (suites/topics.mjs), and pull-request check reads them itself");
  const topics = JSON.parse(value);
  if (!Array.isArray(topics) || topics.some(topic => typeof topic !== 'string')) throw new Error('CI_TOPICS must be a JSON list of topic names');
  return topics;
}

const server = () => (process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');
// missing: what a repository Forgejo doesn't have carries (pull-request check in one); without
// it, that is an error.
export async function readTopics(repo, {token = process.env.TOKEN, get = request, missing} = {}) {
  const value = await get(`${server()}/api/v1/repos/${repo}/topics?limit=50`, {token, allow404: missing !== undefined});
  if (value === null && missing !== undefined) return missing;
  if (!Array.isArray(value?.topics)) throw new Error(`${repo}: Forgejo returned no topic list`);
  return value.topics;
}

// The owners' live repositories, as Forgejo's search returns them, each with its topics:
// archived ones and mirrors aside. What acts on every repository (take-ups, suite upkeep) finds
// them here and chooses by their topics, never by a list.
export const owners = ['romaine-life', 'nelsong6', 'ix'];
export async function ownedRepositories({token = process.env.TOKEN, base = server(), get = request, archived = false} = {}) {
  const found = [];
  for (let page = 1; ; page++) {
    const {data} = await get(`${base}/api/v1/repos/search?limit=50&page=${page}`, {token});
    if (!Array.isArray(data)) throw new Error('Forgejo returned no repository list');
    found.push(...data.filter(r => (archived || !r.archived) && !r.mirror && owners.includes(r.owner?.login)));
    if (data.length < 50) break;
  }
  return found;
}

// A PC's sign-in to Forgejo, as the pr tools find it (agent-tools/forgejo): FORGEJO_TOKEN,
// else the token git's credential helper holds for the host, never prompting.
export function localToken(host = new URL(server()).host) {
  if (process.env.FORGEJO_TOKEN) return process.env.FORGEJO_TOKEN;
  const result = spawnSync('git', ['credential', 'fill'], {input: `protocol=https\nhost=${host}\n\n`, encoding: 'utf8',
    env: {...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never'}});
  const token = result.status === 0 ? result.stdout.match(/^password=(.*)$/m)?.[1] : '';
  if (!token) throw new Error(`no sign-in for ${host}: set FORGEJO_TOKEN or store a Forgejo token in git's credential helper`);
  return token;
}

// The suite action, given the job's token: the running repository's topics, into CI_TOPICS
// for the rest of the job.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = process.env.CI_REPOSITORY || process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('topics.mjs runs in a job, which names its repository');
  const topics = await readTopics(repo);
  console.log(`${repo} topics: ${topics.join(' ') || '(none)'}`);
  if (!process.env.GITHUB_ENV) throw new Error('topics.mjs runs in a job: it sets CI_TOPICS through GITHUB_ENV');
  fs.appendFileSync(process.env.GITHUB_ENV, `CI_TOPICS=${JSON.stringify(topics)}\n`);
}
