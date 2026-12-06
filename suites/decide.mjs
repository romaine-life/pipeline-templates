// What a change to a repository needs from CI, decided in one pass with no network and no
// token: for each suite the repository's topics name (its ci- topics, and default, which every
// repository runs), the outputs its ci.yml scope job would give the pull request, each check it
// runs with the fingerprint of the check's inputs at head, whether the change touched them and
// whether a recorded pass of the same inputs is reused, and the check jobs that run. The suites'
// scope jobs decide through the same code (inputs.mjs, suiteScope); pull-request check runs the
// jobs this names (check.mjs); anvil (romaine-life/merge-queue, MQ-12) runs it for every PR from
// a released version of this package (@romaine-life/ci-suites) and starts each suite's run with
// the jobs and outputs it names, the plan its jobs read as github.event.plan.
//
//   node suites/decide.mjs --dir <checkout> --base <sha> --head <sha> --repo <owner/name> --topics <topic,topic,...>
//     [--passes <file>] [--tags <file>] [--pr <number>] [--companions <file>] [--world <owner/name>]
//
// --passes is the repository's recorded passes, {"<fingerprint>": {"sha", "url", "covered"}}: a
// changed check whose fingerprint is there is reused, and its outputs read as passed. --tags is
// the repository's tags, [{"name", "sha"}]: with them, a suite whose scope stamps the tag its
// merge would take (an image check, a release build) gets it as check-version, numbered as
// actions/release-version numbers it, and attest names what its builds would attest. Prints
// {"version":2,"suitesSHA","pr","attest":{"release","cluster-image","web-image"},"suites":
// {"<suite>":{"workflow","outputs","jobs":{"check-<name>":true},"checks":{"<check>/<variant>":
// {"check","variant","key","fingerprint","cacheKey","producer","changed","reused","pass"?}}}}}.
// The checkout must have head checked out, since the suites read its files as they are on disk;
// base is the commit the change is compared with, as a PR's base. --companions is the pull
// request's upstream companions, [{"repo", "number", "sha"}], as the scope job reads them
// (companions.mjs): the go and rust suites' tests and the release suite's check-build build with
// them, and their heads are in those checks' fingerprints and the release's attested build.
// --world is the root of the world the repository is in, the root naming itself (world.mjs
// worldOf), as the scope job reads it: a world repository's pull request builds and tests nothing
// of its own, no release and no image (inputs.mjs suiteScope; PIPT-107, PIPT-110, PIPT-120).
// Without it the repository is in no world.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import releaseVersion from '../actions/release-version/version.js';
import {capture, suiteCommit} from './lib.mjs';
import {config} from './config.mjs';
import {validTopic} from './topics.mjs';
import {changed, suiteScope} from './inputs.mjs';
import {parseCompanions} from './companions.mjs';
import {checkEntries, suiteWorkflow, tree} from './fingerprints.mjs';
import {planJobs} from './plan-jobs.mjs';
import {localBuilds, matrixOutput, releasePlan} from './release/plan.mjs';
import {buildFingerprint} from './release/prior-build.mjs';
import {imageFingerprint, reusable} from './cluster-service/prior-image.mjs';
import {clusterImages} from './layout.mjs';

export const version = 2;
const commit = /^[0-9a-f]{40,64}$/;
const {nextTag, prefixFrom} = releaseVersion;

// The suites read the checkout from the working directory, so a decision runs alone in its
// process: a second call waits for the first.
let running = Promise.resolve();
export function decide(change) {
  const result = running.then(() => decideIn(change));
  running = result.catch(() => {});
  return result;
}

// A step output a scope job's ci.yml reads: `${{ steps.<id>.outputs.<name> }}`, or several
// joined by ||, the first that isn't empty. A step that doesn't run on a pull request gives ''.
function stepValue(expression, steps) {
  const text = String(expression ?? '');
  if (!text.includes('${{')) return text;
  const inner = text.match(/^\$\{\{\s*(.*?)\s*\}\}$/)?.[1];
  const refs = inner?.split('||').map(part => part.trim().match(/^steps\.([\w-]+)\.outputs\.([\w-]+)$/));
  if (!refs || refs.some(ref => !ref)) throw new Error(`decide can't read the scope job's ${text}`);
  return refs.map(([, step, name]) => steps[step]?.[name] ?? '').find(Boolean) ?? '';
}
// Whether a scope step runs on a pull request: its condition's terms, each the event or a step
// output's value.
function stepRuns(expression, steps) {
  if (expression === undefined) return true;
  return String(expression).split('&&').map(part => part.trim()).every(part => {
    if (part === "github.event_name == 'pull_request'") return true;
    const term = part.match(/^steps\.([\w-]+)\.outputs\.([\w-]+) (==|!=) '([^']*)'$/);
    if (!term) throw new Error(`decide can't read the scope step's condition: ${part}`);
    return ((steps[term[1]]?.[term[2]] ?? '') === term[4]) === (term[3] === '==');
  });
}

// A suite's scope job on a pull request: its steps' outputs (scope.mjs's own, the release plan's,
// the version it stamps), its job outputs as ci.yml maps them, and what it attests. The reuse
// lookup's outputs (fingerprints, reuse) are left out: the passes given stand in for it.
function scopeJob(suite, {scope, release, tags, cfg, repository, entries, companions = []}) {
  const workflow = suiteWorkflow(suite), job = workflow.jobs.scope, steps = {scope, release: {}};
  if (job.steps.some(step => step.id === 'plan')) steps.plan = {matrix: matrixOutput(release.matrix), 'has-local': String(localBuilds(release)), 'local-part': String(release.local)};
  const stamp = job.steps.find(step => step.id === 'version');
  steps.version = {next: ''};
  if (stamp && tags && stepRuns(stamp.if, steps)) {
    const prefix = stepValue(stamp.with?.prefix, steps), file = stepValue(stamp.with?.['prefix-from'], steps);
    const series = prefix || (file ? prefixFrom(file, fs.readFileSync(file, 'utf8')) : '');
    steps.version.next = nextTag(tags.map(tag => tag.name), {series, suffix: stepValue(stamp.with?.suffix, steps)});
  }
  const outputs = {};
  for (const [name, expression] of Object.entries(job.outputs)) if (!['fingerprints', 'reuse'].includes(name)) outputs[name] = stepValue(expression, steps);
  const attest = {};
  for (const step of job.steps.filter(step => /prior-(?:build|image)\.mjs attest/.test(step.run || '') && stepRuns(step.if, steps))) {
    const stamped = stepValue(step.env?.VERSION, steps);
    if (/prior-build\.mjs/.test(step.run)) { attest.release = {version: stamped, fingerprint: buildFingerprint({cfg, version: stamped, plan: release, entries, repository, companions})}; continue; }
    const kind = stepValue(step.run.match(/ attest (.+)$/)[1], steps), section = kind === 'web' ? cfg.web : cfg.cluster;
    const fingerprints = clusterImages(section).filter(image => reusable(image, stamped)).map(image => imageFingerprint({section: image, version: stamped, entries, repository}));
    if (fingerprints.length) attest[`${kind}-image`] = {version: stamped, fingerprint: fingerprints[0], fingerprints};
  }
  return {outputs, attest};
}

async function decideIn({dir, base, head, repository, topics, passes = {}, tags, pr = null, companions = [], world = ''}) {
  if (!dir) throw new Error('decide needs the checkout (dir)');
  if (!commit.test(base || '')) throw new Error(`base must be a full commit hash, not ${base}`);
  if (!commit.test(head || '')) throw new Error(`head must be a full commit hash, not ${head}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '')) throw new Error(`repository must be owner/name, not ${repository}`);
  if (!Array.isArray(topics) || topics.some(topic => !validTopic(topic))) throw new Error(`topics must be a list of Forgejo topics, not ${JSON.stringify(topics)}`);
  if (!passes || typeof passes !== 'object' || Array.isArray(passes) || Object.entries(passes).some(([fingerprint, pass]) => !/^[0-9a-f]{64}$/.test(fingerprint) || !commit.test(pass?.sha || '') || typeof pass.url !== 'string')) throw new Error('passes must map check fingerprints to the pass each records, {sha, url, covered}');
  if (tags !== undefined && (!Array.isArray(tags) || tags.some(tag => typeof tag?.name !== 'string'))) throw new Error('tags must be a list of the repository\'s tags, [{name, sha}]');
  if (pr !== null && !Number.isSafeInteger(pr)) throw new Error(`pr must be a pull request number, not ${pr}`);
  if (world !== '' && !/^[\w.-]+\/[\w.-]+$/.test(world)) throw new Error(`world must be its root's owner/name, not ${world}`);
  parseCompanions(JSON.stringify(companions));
  const from = process.cwd(), named = process.env.CI_REPOSITORY;
  process.chdir(dir);
  // A script that reads the running repository's name (a release's own npm package, packages.mjs)
  // reads the one given, not the checkout's remote or the environment's.
  process.env.CI_REPOSITORY = repository;
  try {
    if (capture('git', ['rev-parse', '--show-cdup']) !== '') throw new Error(`${dir} is inside a checkout, not its top: decide reads the checkout from its root`);
    const at = capture('git', ['rev-parse', 'HEAD']);
    if (at !== head) throw new Error(`${dir} has ${at} checked out, not ${head}: the suites read head's files from the checkout`);
    const cfg = config(repository, topics), files = changed(base, head), suitesSHA = suiteCommit(), entries = tree();
    const release = cfg.suites.includes('release') ? releasePlan(cfg) : null;
    const suites = {}, attest = {release: null, 'cluster-image': null, 'web-image': null};
    for (const suite of ['default', ...cfg.suites]) {
      const entriesOf = await checkEntries(suite, cfg, {suiteSHA: suitesSHA, repository, entries, companions});
      const passOf = key => passes[entriesOf[key]?.fingerprint];
      const {outputs: scope, touched} = await suiteScope(suite, {cfg, files, base, repository, event: 'pull_request', suiteSHA: suitesSHA, passed: key => Boolean(passOf(key)), companions, world});
      const checks = {};
      for (const [key, entry] of Object.entries(entriesOf)) {
        const pass = touched[key] === true ? passOf(key) : undefined;
        checks[key] = {check: entry.check, variant: entry.variant, key, fingerprint: entry.fingerprint, cacheKey: entry.cacheKey, producer: entry.producer, changed: touched[key] === true, reused: Boolean(pass), ...(pass ? {pass} : {})};
      }
      const job = scopeJob(suite, {scope, release, tags, cfg, repository, entries, companions});
      for (const [kind, attested] of Object.entries(job.attest)) attest[kind] ??= attested;
      suites[suite] = {workflow: `${suite}/ci.yml`, outputs: job.outputs, jobs: planJobs(suite, job.outputs), checks};
    }
    return {version, suitesSHA, pr, attest, suites};
  } finally {
    process.chdir(from);
    if (named === undefined) delete process.env.CI_REPOSITORY; else process.env.CI_REPOSITORY = named;
  }
}

const usage = 'usage: decide.mjs --dir <checkout> --base <sha> --head <sha> --repo <owner/name> --topics <topic,topic,...> [--passes <file>] [--tags <file>] [--pr <number>] [--companions <file>] [--world <owner/name>]';
export function parseArguments(args) {
  const flags = {'--dir': 'dir', '--base': 'base', '--head': 'head', '--repo': 'repository', '--topics': 'topics', '--passes': 'passes', '--tags': 'tags', '--pr': 'pr', '--companions': 'companions', '--world': 'world'};
  const change = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = flags[args[i]];
    if (!name || args[i + 1] === undefined || name in change) throw new Error(usage);
    change[name] = args[i + 1];
  }
  for (const name of ['dir', 'base', 'head', 'repository', 'topics']) if (change[name] === undefined) throw new Error(`decide.mjs: --${name === 'repository' ? 'repo' : name} is required`);
  change.dir = path.resolve(change.dir);
  change.topics = change.topics.split(',').map(topic => topic.trim()).filter(Boolean);
  for (const name of ['passes', 'tags']) if (change[name] !== undefined) change[name] = JSON.parse(fs.readFileSync(path.resolve(change[name]), 'utf8'));
  if (change.companions !== undefined) change.companions = parseCompanions(fs.readFileSync(path.resolve(change.companions), 'utf8'));
  if (change.pr !== undefined) {
    if (!/^[1-9]\d*$/.test(change.pr)) throw new Error(`decide.mjs: --pr must be a pull request number, not ${change.pr}`);
    change.pr = Number(change.pr);
  }
  return change;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(await decide(parseArguments(process.argv.slice(2))))}\n`);
}
