// Aligns every owned repository to fleet.json: its ci- topics name exactly its suites, its
// setting topics (topics.mjs) exactly the entry's topics, and its default branch, once it
// has a commit, requires each suite's pull-request statuses. A repository the list doesn't
// name carries neither, and one it names that has since been archived is left as it is: the
// list only sets the topics, and what acts on a repository reads them (PIPT-78). Any other
// topic (one set by hand) is left as it is. `plan` prints what would change and proves the
// token may write by writing one repository's settings back unchanged; `apply` changes them.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {request} from './lib.mjs';
import {fleet} from './config.mjs';
import {isSettingTopic, ownedRepositories} from './topics.mjs';

const server = () => (process.env.GITHUB_SERVER_URL || 'https://forgejo.romaine.life').replace(/\/$/, '');
const api = p => `${server()}/api/v1${p}`;
const send = (method, p, body) => request(api(p), {method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});

export function topicsFor(current, suites, settings = []) {
  const want = [...current.filter(t => !t.startsWith('ci-') && !isSettingTopic(t)), ...suites.map(s => `ci-${s}`), ...settings].sort();
  if (want.length > 25) throw new Error(`more than Forgejo's 25 topics: ${want.join(' ')}`);
  return want;
}

// emptyRule says rule is exactly what align makes for a branch: pushes refused, these
// checks required. Only that one is taken off an empty repository; one set by hand stays.
export function emptyRule(rule, checks) {
  return rule.enable_push === false && rule.enable_status_check === true && same([...(rule.status_check_contexts || [])].sort(), [...checks].sort());
}

export function checksFor(suites) {
  return ['default', ...[...suites].sort()].map(s => `Suite ${s} / * (pull_request)`);
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// The locks of a release's latest downloads (release/dependencies.json) that don't exist yet:
// nothing has pinned that source, so its first pin is taken (release/dependencies.yml), as a
// later one is when someone asks for the newest.
export function missingPins(text, exists) {
  let entries;
  try { entries = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(entries)) return [];
  return [...new Set(entries.filter(e => e?.latest && e.lock).map(e => e.lock))].filter(lock => !exists(lock));
}

const read = async (repo, file) => request(api(`/repos/${repo.full_name}/contents/${encodeURIComponent(file).replace(/%2F/g, '/')}?ref=${encodeURIComponent(repo.default_branch)}`), {allow404: true});
const suitesRepository = 'romaine-life/pipeline-templates';

// The list's names against the owners' repositories: a live one is aligned, an archived one
// skipped with a line saying so, and any other name is a mistake. It returns the live ones.
export function listed(names, found, log = console.log) {
  const archived = new Set(found.filter(r => r.archived).map(r => r.full_name));
  const live = found.filter(r => !r.archived);
  const known = new Set(live.map(r => r.full_name));
  for (const name of names) {
    if (archived.has(name)) log(`${name}: archived, so left as it is (fleet.json still names it)`);
    else if (!known.has(name)) throw new Error(`fleet.json names ${name}, which is not a live repository`);
  }
  return live;
}

export async function align(mode, repos = fleet()) {
  if (!['plan', 'apply'].includes(mode)) throw new Error('fleet.mjs plan|apply');
  const all = listed(Object.keys(repos), await ownedRepositories({base: server(), archived: true}));
  let changes = 0;
  for (const repo of all) {
    const suites = repos[repo.full_name]?.suites;
    const {topics} = await request(api(`/repos/${repo.full_name}/topics?limit=50`));
    const want = topicsFor(topics, suites || [], repos[repo.full_name]?.topics);
    if (!same([...topics].sort(), want)) {
      changes++;
      console.log(`${repo.full_name}: topics ${JSON.stringify(topics)} -> ${JSON.stringify(want)}`);
      if (mode === 'apply') await send('PUT', `/repos/${repo.full_name}/topics`, {topics: want});
    }
    if (!suites) continue;
    // A repository proven on a pipeline-templates branch (CI_SUITES_REF) goes back to main once
    // that branch is gone: Forgejo loads no suite from a ref that doesn't exist.
    const pilot = await request(api(`/repos/${repo.full_name}/actions/variables/CI_SUITES_REF`), {allow404: true});
    if (pilot?.data && !await request(api(`/repos/${suitesRepository}/branches/${encodeURIComponent(pilot.data)}`), {allow404: true})) {
      changes++;
      console.log(`${repo.full_name}: CI_SUITES_REF ${pilot.data}, a branch that no longer exists -> main`);
      if (mode === 'apply') await request(api(`/repos/${repo.full_name}/actions/variables/CI_SUITES_REF`), {method: 'DELETE'});
    }
    if (suites.includes('release')) {
      const list = await read(repo, 'release/dependencies.json');
      const text = list?.content ? Buffer.from(list.content, 'base64').toString('utf8') : '';
      const present = new Set();
      for (const lock of missingPins(text, () => false)) if (await read(repo, lock)) present.add(lock);
      const missing = missingPins(text, lock => present.has(lock));
      if (missing.length) {
        changes++;
        console.log(`${repo.full_name}: takes its first pin (${missing.join(', ')})`);
        if (mode === 'apply') await send('POST', `/repos/${repo.full_name}/actions/workflows/${encodeURIComponent('release/dependencies.yml')}/dispatches`, {ref: repo.default_branch});
      }
    }
    const rules = await request(api(`/repos/${repo.full_name}/branch_protections`));
    const rule = rules.find(r => (r.rule_name || r.branch_name) === repo.default_branch);
    const checks = checksFor(suites);
    // An empty repository has no branch for a pull request to target, so a protected one
    // could never take its first commit: it is protected once that commit is pushed. A rule
    // this made on one before it waited is taken off.
    if (repo.empty) {
      if (rule && emptyRule(rule, checks)) {
        changes++;
        console.log(`${repo.full_name}: empty, so its first push can land: required checks ${JSON.stringify(rule.status_check_contexts)} -> none until it has a commit`);
        if (mode === 'apply') await request(api(`/repos/${repo.full_name}/branch_protections/${encodeURIComponent(rule.rule_name || rule.branch_name)}`), {method: 'DELETE'});
      } else if (!rule) console.log(`${repo.full_name}: empty; its required checks are set once it has a commit`);
      continue;
    }
    if (rule && rule.enable_status_check && same([...(rule.status_check_contexts || [])].sort(), [...checks].sort())) continue;
    changes++;
    console.log(`${repo.full_name}: required checks ${JSON.stringify(rule?.status_check_contexts || null)} -> ${JSON.stringify(checks)}`);
    if (mode !== 'apply') continue;
    if (rule) await send('PATCH', `/repos/${repo.full_name}/branch_protections/${encodeURIComponent(rule.rule_name || rule.branch_name)}`, {enable_status_check: true, status_check_contexts: checks});
    else await send('POST', `/repos/${repo.full_name}/branch_protections`, {rule_name: repo.default_branch, enable_push: false, enable_status_check: true, status_check_contexts: checks});
  }
  if (mode === 'plan') {
    // The token must be able to write what apply writes: write this repository's own
    // topics back unchanged.
    const self = process.env.GITHUB_REPOSITORY || 'romaine-life/pipeline-templates';
    const {topics} = await request(api(`/repos/${self}/topics`));
    await send('PUT', `/repos/${self}/topics`, {topics});
  }
  console.log(`${changes} change(s) ${mode === 'apply' ? 'made' : 'to make'}`);
  return changes;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await align(process.argv[2]);
