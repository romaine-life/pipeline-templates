// Go modules among our repositories (PIPT-34). A repository whose root go.mod names a module
// under github.com/romaine-life/ (served from Forgejo, the GOPRIVATE prefix go/dependencies.mjs
// sets) releases it with each release; each fleet repository with
// the go suite whose go.mod requires it then gets a take-up (go/dependencies.yml), which takes
// the newest version of every such module its go.mod requires. Nothing lists who uses what:
// go.mod says it.
import fs from 'node:fs';
import {post, request} from '../lib.mjs';
import {currentRepository, fleet} from '../config.mjs';

const server = () => process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life';
export const prefix = 'github.com/romaine-life/';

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

// The module this repository releases, when its root go.mod names one under the prefix.
export function ownModule(read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null) {
  const text = read('go.mod');
  if (!text) return null;
  const {module} = parseGoMod(text);
  return module?.startsWith(prefix) ? module : null;
}

// The modules under the prefix a go.mod requires.
export function ownRequires(text) {
  const {module, requires} = parseGoMod(text);
  return [...new Set(requires.filter(path => path.startsWith(prefix) && path !== module))].sort();
}

// Whether a fleet repository is no-take-up: its requirements move only by hand, so no take-up
// is dispatched to it and one dispatched anyway (strip-owner's) changes nothing (AHT-257).
export const noTakeUp = (repository, repos = fleet()) => Boolean(repos[repository]?.topics?.includes('no-take-up'));

// Modules no take-up takes while their repositories are taken apart (AHT-231 stage 6,
// AGT-85). Each merge to one released it into every repository requiring it, each of those
// then released and delivered to every PC, and the split's merges queued 160 jobs on
// 2026-11-29. Their shared packages move to repositories of their own; a repository moves
// to those by hand, and keeps the version it has of these. Neither the release's dispatch
// nor the take-up job (whoever dispatched it, strip-owner included) takes them.
export const heldModules = new Set([`${prefix}agent-tools`, `${prefix}at-home-tools`]);

// What a take-up takes: the modules under the prefix a go.mod requires, held ones aside.
export function takenUp(text) {
  return ownRequires(text).filter(module => !heldModules.has(module));
}

// The fleet repositories with the go suite whose root go.mod requires a module; none for a
// held module.
export async function consumers(module, {token, repos = fleet(), base = server(), self = currentRepository()} = {}) {
  if (heldModules.has(module)) return [];
  const found = [];
  for (const [repository, entry] of Object.entries(repos)) {
    if (repository === self || !entry.suites?.includes('go') || noTakeUp(repository, repos)) continue;
    const repo = await request(`${base}/api/v1/repos/${repository}`, {token, allow404: true});
    if (!repo || repo.empty || repo.archived) continue;
    const text = await request(`${base}/api/v1/repos/${repository}/raw/go.mod?ref=${encodeURIComponent(repo.default_branch)}`, {token, allow404: true, text: true});
    if (text && parseGoMod(text).requires.includes(module)) found.push({repository, workflow: 'go/dependencies.yml', branch: repo.default_branch});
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
