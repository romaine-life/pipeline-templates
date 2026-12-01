// Go modules among our repositories (PIPT-34). A repository whose root go.mod names a module
// under one of our prefixes (go/environment.mjs; served from Forgejo) releases it with each release; each live repository with
// the go suite (its ci-go topic) whose go.mod requires it then gets a take-up (go/dependencies.yml), which takes
// the newest version of every such module its go.mod requires. Nothing lists who uses what:
// go.mod says it.
import fs from 'node:fs';
import {post, request} from '../lib.mjs';
import {currentRepository} from '../config.mjs';
import {currentTopics, ownedRepositories} from '../topics.mjs';
import {ours, prefixes} from './environment.mjs';
export {ours, prefixes};

const server = () => process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life';

// go.mod's module path, and the module paths its require directives name, single-line and
// block form alike, indirect ones included.
export function parseGoMod(text) {
  const lines = text.split(/\r?\n/).map(line => line.replace(/\/\/.*$/, '').trim());
  const module = lines.map(line => line.match(/^module\s+"?([^\s"]+)"?$/)).find(Boolean)?.[1] || null;
  const requires = [];
  let block = false;
  for (const line of lines) {
    if (block) {
      if (line === ')') block = false;
      else if (line) requires.push(line.split(/\s+/)[0].replace(/^"|"$/g, ''));
    } else if (/^require\s*\($/.test(line)) block = true;
    else {
      const single = line.match(/^require\s+"?([^\s"(]+)"?\s+\S+$/);
      if (single) requires.push(single[1]);
    }
  }
  return {module, requires};
}

// The module this repository releases, when its root go.mod names one of ours.
export function ownModule(read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null) {
  const text = read('go.mod');
  if (!text) return null;
  const {module} = parseGoMod(text);
  return module && ours(module) ? module : null;
}

// The modules of ours a go.mod requires.
export function ownRequires(text) {
  const {module, requires} = parseGoMod(text);
  return [...new Set(requires.filter(path => ours(path) && path !== module))].sort();
}

// Whether a repository is no-take-up, by the topics it carries: its requirements move only by
// hand, so no take-up is dispatched to it and one dispatched anyway (strip-owner's) changes
// nothing (AHT-257).
export const noTakeUp = (topics = currentTopics()) => topics.includes('no-take-up');

// The live repositories with the go suite whose root go.mod requires a module, found by their
// topics on Forgejo.
export async function consumers(module, {token, base = server(), self = currentRepository(), repos} = {}) {
  repos ??= await ownedRepositories({token, base});
  const found = [];
  for (const repo of repos) {
    const topics = repo.topics || [];
    if (repo.full_name === self || repo.empty || !topics.includes('ci-go') || noTakeUp(topics)) continue;
    const text = await request(`${base}/api/v1/repos/${repo.full_name}/raw/go.mod?ref=${encodeURIComponent(repo.default_branch)}`, {token, allow404: true, text: true});
    if (text && parseGoMod(text).requires.includes(module)) found.push({repository: repo.full_name, workflow: 'go/dependencies.yml', branch: repo.default_branch});
  }
  return found;
}

// A released module's take-up, dispatched to each repository that requires it.
export async function dispatchConsumers(module, token = process.env.DISPATCH_TOKEN) {
  if (!token) throw new Error('dispatching take-ups requires a Forgejo write token from actions/forgejo-token');
  for (const target of await consumers(module, {token})) {
    await post(`${server()}/api/v1/repos/${target.repository}/actions/workflows/${encodeURIComponent(target.workflow)}/dispatches`, {ref: target.branch}, {token});
    console.log(`${target.repository}: ${target.workflow} takes up ${module}`);
  }
}
