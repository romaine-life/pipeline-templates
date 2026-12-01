import path from 'node:path';
import {capture, readJSON, templates} from './lib.mjs';
import {applierTopic, currentTopics, isSettingTopic, providerType, resolve, validTopic} from './topics.mjs';
import {layout} from './layout.mjs';

// A fleet entry, as fleet.json holds it for the Fleet workflow to set: its suites, which become
// its ci- topics, and its setting topics (topics.mjs), what applies the repository where it runs
// (nas, applier-<service>.<where>) among them. Nothing else reads the list: a repository's
// settings are the topics it carries (config below). Everything else follows from the
// repository (layout.mjs, conventions.mjs).
const fields = ['suites', 'topics'];
export const suiteNames =['default', 'go', 'rust', 'cmake', 'dotnet', 'python', 'release', 'cluster-service', 'web-app', 'tofu', 'docs', 'powershell', 'android'];

export function currentRepository() {
  if (process.env.CI_REPOSITORY) return process.env.CI_REPOSITORY;
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  const url = capture('git', ['remote', 'get-url', 'origin']).replace(/\.git$/, '');
  return url.split(/[/:]/).slice(-2).join('/');
}

// The list the Fleet workflow sets the topics from (fleet.mjs), until infra-bootstrap's
// OpenTofu sets them (PIPT-78).
export function fleet(file = path.join(templates, 'fleet.json')) {
  const value = readJSON(file);
  if (!value.repos || Array.isArray(value.repos) || typeof value.repos !== 'object') throw new Error('fleet.json needs a repos map');
  for (const [repo, entry] of Object.entries(value.repos)) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`fleet.json: not an owner/repo name: ${repo}`);
    validate(entry, repo);
  }
  return value.repos;
}

// A repository's suites are its ci- topics, default aside: it always runs.
export const suitesOf = topics => [...new Set(topics.filter(topic => topic.startsWith('ci-')).map(topic => topic.slice(3)))]
  .filter(suite => suite !== 'default' && suiteNames.includes(suite)).sort();

// A repository's settings are the topics it carries, read from Forgejo when it runs
// (topics.mjs): its suites and the selections its setting topics make, with the names its own
// name gives and what its files decide (layout.mjs). One with no ci- topic runs no suite, and
// one that carries neither kind, as Fleet leaves a repository the list doesn't name, has no settings.
export function config(repo = currentRepository(), topics = currentTopics(), checkout) {
  const entry = {suites: suitesOf(topics), topics: [...new Set(topics.filter(isSettingTopic))].sort()};
  if (!entry.suites.length && !entry.topics.length) return {suites: []};
  validate(entry, repo);
  return layout(settings(resolve(entry, entry.topics, repo)), repo, checkout);
}

// A repository's suites and setting topics, as a fleet entry or as it carries them; the
// settings its topics give it must hold too.
export function validate(value, where = 'fleet entry') {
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
  // A Go library that is also a cluster service (fzt-frontend) releases both under one tag.
  if (value.release?.module && (['toolchains', 'external', 'assets'].some(f => value.release[f] !== undefined) || ![undefined, 'cluster'].includes(value.release.image))) throw new Error('release.module tags a Go library and publishes its source, with at most its cluster image; it builds nothing else');
  // A provider's versions are tofu's, X.Y.Z, and it ships programs.
  if (value.release?.tofuProvider && (value.release.suffix || value.release.module || !value.release.toolchains?.length)) throw new Error('release.tofuProvider builds a provider program with a release toolchain, versioned X.Y.Z');
  if (value.release?.image && !['cluster','web'].includes(value.release.image)) throw new Error('release.image must be cluster or web');
  // The Android toolchain is installed on Linux runners alone (android/toolchain.mjs).
  if (value.android?.platforms?.includes('windows-latest')) throw new Error('android tests run on Linux: the Android toolchain has no Windows build here');
  if (value.release?.image && !value[value.release.image]?.image) throw new Error('joined image release needs the corresponding image configuration');
  return value;
}
