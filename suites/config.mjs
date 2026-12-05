import {capture} from './lib.mjs';
import {applierTopic, currentTopics, isSettingTopic, providerType, resolve, validTopic} from './topics.mjs';
import {layout} from './layout.mjs';

// A repository's CI is the topics it carries on Forgejo: its suites, its ci- topics, and its
// setting topics (topics.mjs), what applies the repository where it runs (nas,
// applier-<service>.<where>) among them. infra-bootstrap's list sets them
// (tofu/forgejo-repositories.tf, PIPT-78); nothing here reads it. Everything else follows from
// the repository (layout.mjs, conventions.mjs).
const fields = ['suites', 'topics'];
export const suiteNames = ['default', 'go', 'rust', 'cmake', 'dotnet', 'python', 'release', 'cluster-service', 'web-app', 'tofu', 'docs', 'powershell', 'android'];

export function currentRepository() {
  if (process.env.CI_REPOSITORY) return process.env.CI_REPOSITORY;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const url = capture('git', ['remote', 'get-url', 'origin']).replace(/\.git$/, '');
  return url.split(/[/:]/).slice(-2).join('/');
}

// A repository's suites are its ci- topics, default aside: it always runs.
export const suitesOf = topics => [...new Set(topics.filter(topic => topic.startsWith('ci-')).map(topic => topic.slice(3)))]
  .filter(suite => suite !== 'default' && suiteNames.includes(suite)).sort();

// A repository's settings are the topics it carries, read from Forgejo when it runs
// (topics.mjs): its suites and the selections its setting topics make, with the names its own
// name gives and what its files decide (layout.mjs). One with no ci- topic runs no suite, and
// one that carries neither kind has no settings.
export function config(repo = currentRepository(), topics = currentTopics(), checkout) {
  const entry = {suites: suitesOf(topics), topics: [...new Set(topics.filter(isSettingTopic))].sort()};
  if (!entry.suites.length && !entry.topics.length) return {suites: []};
  validate(entry, repo);
  return layout(settings(resolve(entry, entry.topics, repo)), repo, checkout);
}

// A repository's suites and setting topics, as it carries them; the settings its topics give
// it must hold too, so a suite fails a combination that can't run.
export function validate(value, where = 'repository') {
  if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(`${where} must be an object`);
  if (!Array.isArray(value.suites) || value.suites.some(s => !suiteNames.includes(s) || s === 'default') || new Set(value.suites).size !== value.suites.length) {
    throw new Error(`${where}: suites must name each suite once (default is always included)`);
  }
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw new Error(`${where}: unknown field ${key}`);
  const topics = value.topics ?? [];
  if (!Array.isArray(topics) || new Set(topics).size !== topics.length || topics.some(topic => !validTopic(topic) || !isSettingTopic(topic))) {
    throw new Error(`${where}: topics must name each setting topic once (suites are ci- topics, from suites)`);
  }
  // One service applies a repository; homesvc's is nas, which it reads (topics.mjs).
  const appliers = topics.filter(topic => applierTopic.test(topic));
  if (appliers.length > 1) throw new Error(`${where}: one applier- topic names what applies the repository, not ${appliers.join(' and ')}`);
  if (appliers.length && (topics.includes('nas') || appliers[0] === 'applier-homesvc.nas')) throw new Error(`${where}: a repository homesvc applies on the NAS carries nas, which homesvc reads, not an applier- topic`);
  // Forgejo keeps at most 25 topics on a repository.
  if (value.suites.length + topics.length > 25) throw new Error(`${where}: more than 25 topics`);
  if (topics.includes('web-static') && topics.includes('web-image')) throw new Error(`${where}: a web app deploys a Static Web App (web-static) or an image (web-image), not both`);
  const repo = /^[\w.-]+\/[\w.-]+$/.test(where) ? where : undefined;
  if (topics.includes('release-tofu-provider') && repo) providerType(repo);
  settings(resolve(value, topics, repo));
  return value;
}

// The settings a repository runs with: its entry, resolved with its topics.
function settings(value) {
  // A library (Go module or Cargo crate) that is also a cluster service (fzt-frontend) releases both under one tag.
  if (value.release?.module && (['toolchains', 'external', 'assets'].some(f => value.release[f] !== undefined) || ![undefined, 'cluster'].includes(value.release.image))) throw new Error('release.module tags a library (Go module or Cargo crate) and publishes its source, with at most its cluster image; it builds nothing else');
  // A library is built into what uses it, never installed on a PC itself: a component that joins
  // ordos (ATT-55) leaves app as it takes release-module, and its programs ship in ordos's release.
  if (value.release?.module && value.release.app) throw new Error('release.module tags a library, which no PC installs: drop app (an in-world component ships inside ordos)');
  // A module with a joined cluster image also publishes the Linux programs that image's pod stages
  // from its release (spotify-player's session, PIPT-18, ORD-23), built on the module job's Linux
  // runner (release/programs.mjs). Nothing else of a module's is built: its PC programs ship in ordos.
  if (value.release?.module && value.release.rustTargets && (value.release.image !== 'cluster' || value.release.rustTargets.some(part => !part.target.endsWith('-unknown-linux-gnu')))) throw new Error("release.module builds Rust targets only for its cluster image's pod: rust-build-linux- topics, with a joined cluster image");
  // A provider's versions are tofu's, X.Y.Z, and it ships programs.
  if (value.release?.tofuProvider && (value.release.suffix || value.release.module || !value.release.toolchains?.length)) throw new Error('release.tofuProvider builds a provider program with a release toolchain, versioned X.Y.Z');
  if (value.release?.image && !['cluster','web'].includes(value.release.image)) throw new Error('release.image must be cluster or web');
  // The Android toolchain is installed on Linux runners alone (android/toolchain.mjs).
  if (value.android?.platforms?.includes('windows-latest')) throw new Error('android tests run on Linux: the Android toolchain has no Windows build here');
  if (value.release?.image && !value[value.release.image]?.image) throw new Error('joined image release needs the corresponding image configuration');
  return value;
}
