// What a change to a repository needs from CI, decided in one pass with no network and no
// token: for each suite the repository's topics name (its ci- topics, and default, which every
// repository runs), the outputs its ci.yml jobs read and each check it runs, with the
// fingerprint of the check's inputs at head and whether the change touched them. Whether an
// earlier run of the same inputs passed is not decided here (reuse.mjs): a check whose inputs
// changed is changed, and its output true, whatever ran before. The suites' scope jobs decide
// through the same code (inputs.mjs, suiteScope), and pull-request check runs the checks this
// names (check.mjs); anvil (romaine-life/merge-queue, MQ-5) runs it for every PR from a
// released version of this package (@romaine-life/ci-suites).
//
//   node suites/decide.mjs --dir <checkout> --base <sha> --head <sha> --repo <owner/name> --topics <topic,topic,...>
//
// prints {"version":1,"suites":{"<suite>":{"workflow","outputs","checks":{"<check>/<variant>":
// {"check","variant","key","fingerprint","cacheKey","producer","changed"}}}}}. The checkout must
// have head checked out, since the suites read its files as they are on disk; base is the
// commit the change is compared with, as a PR's base.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {capture, suiteCommit} from './lib.mjs';
import {config} from './config.mjs';
import {validTopic} from './topics.mjs';
import {changed, suiteScope} from './inputs.mjs';
import {checkEntries, tree} from './fingerprints.mjs';

export const version = 1;
const commit = /^[0-9a-f]{40,64}$/;

// The suites read the checkout from the working directory, so a decision runs alone in its
// process: a second call waits for the first.
let running = Promise.resolve();
export function decide(change) {
  const result = running.then(() => decideIn(change));
  running = result.catch(() => {});
  return result;
}

async function decideIn({dir, base, head, repository, topics}) {
  if (!dir) throw new Error('decide needs the checkout (dir)');
  if (!commit.test(base || '')) throw new Error(`base must be a full commit hash, not ${base}`);
  if (!commit.test(head || '')) throw new Error(`head must be a full commit hash, not ${head}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '')) throw new Error(`repository must be owner/name, not ${repository}`);
  if (!Array.isArray(topics) || topics.some(topic => !validTopic(topic))) throw new Error(`topics must be a list of Forgejo topics, not ${JSON.stringify(topics)}`);
  const from = process.cwd();
  process.chdir(dir);
  try {
    if (capture('git', ['rev-parse', '--show-cdup']) !== '') throw new Error(`${dir} is inside a checkout, not its top: decide reads the checkout from its root`);
    const at = capture('git', ['rev-parse', 'HEAD']);
    if (at !== head) throw new Error(`${dir} has ${at} checked out, not ${head}: the suites read head's files from the checkout`);
    const cfg = config(repository, topics), files = changed(base, head), suiteSHA = suiteCommit(), entries = tree();
    const suites = {};
    for (const suite of ['default', ...cfg.suites]) {
      const {outputs, touched} = await suiteScope(suite, {cfg, files, base, repository, event: 'pull_request', suiteSHA});
      const checks = {};
      for (const [key, entry] of Object.entries(await checkEntries(suite, cfg, {suiteSHA, repository, entries}))) {
        checks[key] = {check: entry.check, variant: entry.variant, key, fingerprint: entry.fingerprint, cacheKey: entry.cacheKey, producer: entry.producer, changed: touched[key] === true};
      }
      suites[suite] = {workflow: `${suite}/ci.yml`, outputs, checks};
    }
    return {version, suites};
  } finally {
    process.chdir(from);
  }
}

export function parseArguments(args) {
  const flags = {'--dir': 'dir', '--base': 'base', '--head': 'head', '--repo': 'repository', '--topics': 'topics'};
  const change = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = flags[args[i]];
    if (!name || args[i + 1] === undefined || name in change) throw new Error('usage: decide.mjs --dir <checkout> --base <sha> --head <sha> --repo <owner/name> --topics <topic,topic,...>');
    change[name] = args[i + 1];
  }
  for (const name of Object.values(flags)) if (change[name] === undefined) throw new Error(`decide.mjs: --${name === 'repository' ? 'repo' : name} is required`);
  change.dir = path.resolve(change.dir);
  change.topics = change.topics.split(',').map(topic => topic.trim()).filter(Boolean);
  return change;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(await decide(parseArguments(process.argv.slice(2))))}\n`);
}
