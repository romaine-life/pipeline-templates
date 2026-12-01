// Keeps the repositories on the suites in step with them, from each repository's own state on
// Forgejo (the Suite upkeep workflow, after each push to main here). Which topics a repository
// carries and which suites its default branch requires are infra-bootstrap's list
// (tofu/forgejo-repositories.tf, PIPT-78); this reads only what the repositories carry:
//
// - A repository on the suites (a ci- topic) whose CI_SUITES_REF names a pipeline-templates
//   branch that no longer exists goes back to main: Forgejo loads no suite from a ref that
//   doesn't exist.
// - A release repository (ci-release) with a download that keeps only its newest file (latest)
//   and has no lock yet takes its first pin: its release/dependencies.yml runs.
//
// `plan` prints what it would do; `apply` does it.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {request} from './lib.mjs';
import {suitesOf} from './config.mjs';
import {ownedRepositories} from './topics.mjs';

const server = () => (process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');
const api = p => `${server()}/api/v1${p}`;
const suitesRepository = 'romaine-life/pipeline-templates';

// The locks of a release's latest downloads (release/dependencies.json) that don't exist yet:
// nothing has pinned that source, so its first pin is taken (release/dependencies.yml), as a
// later one is when someone asks for the newest.
export function missingPins(text, exists) {
  let entries;
  try { entries = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(entries)) return [];
  return [...new Set(entries.filter(e => e?.latest && e.lock).map(e => e.lock))].filter(lock => !exists(lock));
}

const read = (repo, file, get) => get(api(`/repos/${repo.full_name}/contents/${encodeURIComponent(file).replace(/%2F/g, '/')}?ref=${encodeURIComponent(repo.default_branch)}`), {allow404: true});

export async function upkeep(mode, {repos, get = request, log = console.log} = {}) {
  if (!['plan', 'apply'].includes(mode)) throw new Error('upkeep.mjs plan|apply');
  repos ??= await ownedRepositories({base: server(), get});
  let changes = 0;
  for (const repo of repos) {
    const suites = suitesOf(repo.topics || []);
    if (!suites.length) continue;
    const pilot = await get(api(`/repos/${repo.full_name}/actions/variables/CI_SUITES_REF`), {allow404: true});
    if (pilot?.data && !await get(api(`/repos/${suitesRepository}/branches/${encodeURIComponent(pilot.data)}`), {allow404: true})) {
      changes++;
      log(`${repo.full_name}: CI_SUITES_REF ${pilot.data}, a branch that no longer exists -> main`);
      if (mode === 'apply') await get(api(`/repos/${repo.full_name}/actions/variables/CI_SUITES_REF`), {method: 'DELETE'});
    }
    if (!suites.includes('release') || repo.empty) continue;
    const list = await read(repo, 'release/dependencies.json', get);
    const text = list?.content ? Buffer.from(list.content, 'base64').toString('utf8') : '';
    const present = new Set();
    for (const lock of missingPins(text, () => false)) if (await read(repo, lock, get)) present.add(lock);
    const missing = missingPins(text, lock => present.has(lock));
    if (missing.length) {
      changes++;
      log(`${repo.full_name}: takes its first pin (${missing.join(', ')})`);
      if (mode === 'apply') await get(api(`/repos/${repo.full_name}/actions/workflows/${encodeURIComponent('release/dependencies.yml')}/dispatches`), {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ref: repo.default_branch})});
    }
  }
  log(`${changes} change(s) ${mode === 'apply' ? 'made' : 'to make'}`);
  return changes;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await upkeep(process.argv[2]);
