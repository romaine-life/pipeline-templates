// What a merge at a commit would release, decided before the merge (MQ-11, anvil stage 6b): anvil
// (romaine-life/merge-queue) plans a landing's bumps and the tags they will take before it pushes
// any of them, and builds their releases ahead (release/group.yml). It runs this from the released
// package (@romaine-life/ci-suites) in its clone, checked out at the planned commit, with the
// repository's tags; no network, no token. The answer is the release suite's own: whether the
// merge's scope would release (release.mjs releaseScope, the files the release reads changed since
// its last release), the tag its reserve would take (actions/release-version nextTag), and the
// release plan its build jobs would follow (plan.mjs releasePlan).
//
//   node suites/release/predict.mjs --dir <checkout> --repo <owner/name> --topics <topic,...> --tags <file> [--latest <tag>]
//
// --tags holds the repository's tags, [{"name","sha"}], each sha the commit it is on. The release
// a merge compares with is Forgejo's latest release, which tags alone don't name: --latest names
// it, and without it the series' newest numbered tag stands in, which is the same unless a
// release run reserved a tag and failed before publishing. Prints {"version":1,"repository",
// "commit","releases","why","base":{"tag","sha"}|null,"tag","module","app","image","local",
// "parts":[...],"external":[...]}; parts are the release plan's matrix entries (plan.mjs).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import releaseVersion from '../../actions/release-version/version.js';
import {capture} from '../lib.mjs';
import {config} from '../config.mjs';
import {validTopic} from '../topics.mjs';
import {relevant} from '../input-patterns.mjs';
import {found} from '../fingerprints.mjs';
import {changedFor} from '../comments.mjs';
import {releaseManifest} from '../conventions.mjs';
import {releaseOwn} from './inputs.mjs';
import {releasePlan} from './plan.mjs';
import {pinnedSeries} from './snapshots.mjs';

export const version = 1;
const {nextTag, numberedIn, prefixFrom, seriesOf} = releaseVersion;
const commit = /^[0-9a-f]{40,64}$/;

// The series a release numbers in and its suffix, as the scope job hands them to
// actions/release-version (inputs.mjs suiteScope: prefix, prefix-from, suffix).
export function series(cfg) {
  const pinned = pinnedSeries(cfg);
  if (pinned) return {series: pinned, suffix: cfg.release?.suffix || ''};
  if (!cfg.release?.fromManifest) return {series: '', suffix: cfg.release?.suffix || ''};
  const file = releaseManifest();
  return {series: prefixFrom(file, fs.readFileSync(file, 'utf8')), suffix: cfg.release?.suffix || ''};
}

// The tag a release takes next, and the newest numbered tag of its series (the release a merge
// compares with when no --latest names it), from the repository's tags.
export function tagsFor(names, numbering) {
  const resolved = seriesOf(names, numbering);
  const numbered = numberedIn(names.map(name => ({name})), resolved, numbering.suffix);
  return {next: nextTag(names, numbering), newest: numbered[0]?.name ?? null};
}

// The release's shape, which needs no history: the plan's parts and what kind of release it is.
export function shape(cfg) {
  const plan = releasePlan(cfg);
  return {module: cfg.release?.module === true, app: plan.app, image: plan.image, local: plan.local, parts: plan.matrix.include, external: plan.external};
}

const emptyTree = () => capture('git', ['hash-object', '-t', 'tree', '--stdin'], {stdio: ['pipe', 'pipe', 'inherit'], input: ''});

// The prediction for the checkout this process runs in, at its HEAD.
export async function predictHere({repository, topics, tags, latest}) {
  const head = capture('git', ['rev-parse', 'HEAD']);
  const cfg = config(repository, topics);
  const answer = {version, repository, commit: head, releases: false, why: '', base: null, tag: null, module: false, app: false, image: '', local: false, parts: [], external: []};
  if (!cfg.suites?.includes('release')) return {...answer, why: 'not on the release suite (no ci-release topic)'};
  Object.assign(answer, shape(cfg));
  const names = tags.map(tag => tag.name), {next, newest} = tagsFor(names, series(cfg));
  answer.tag = next;
  const baseName = latest ?? newest;
  if (baseName) {
    const entry = tags.find(tag => tag.name === baseName);
    if (!entry) throw new Error(`the latest release ${baseName} isn't among the tags given`);
    if (!commit.test(entry.sha || '')) throw new Error(`tag ${baseName} names no commit (sha ${JSON.stringify(entry.sha)})`);
    try { capture('git', ['cat-file', '-e', `${entry.sha}^{commit}`], {stdio: ['ignore', 'pipe', 'ignore']}); }
    catch { throw new Error(`${baseName}'s commit ${entry.sha} isn't in the checkout: the prediction diffs against it`); }
    answer.base = {tag: baseName, sha: entry.sha};
  }
  // releaseScope's comparison: the files the release reads, changed since its last release, a
  // change that only edited comments aside (comments.mjs). A first release reads the whole tree.
  const from = answer.base?.sha ?? emptyTree();
  const files = capture('git', ['diff', '--name-only', '-z', '--no-renames', from, 'HEAD']).split('\0').filter(Boolean);
  const job = 'release.build';
  answer.releases = relevant(changedFor(files, from)(job), job, await found(job, cfg), releaseOwn(cfg));
  answer.why = answer.releases ? `what the release reads changed since ${answer.base?.tag ?? 'the start (no release yet)'}` : `nothing the release reads changed since ${answer.base.tag}`;
  return answer;
}

// The suites read the checkout from the working directory, so a prediction runs alone in its
// process, in the checkout, as decide.mjs does.
let running = Promise.resolve();
export function predict(change) {
  const result = running.then(() => predictIn(change));
  running = result.catch(() => {});
  return result;
}
async function predictIn({dir, repository, topics, tags, latest}) {
  if (!dir) throw new Error('predict needs the checkout (dir)');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '')) throw new Error(`repository must be owner/name, not ${repository}`);
  if (!Array.isArray(topics) || topics.some(topic => !validTopic(topic))) throw new Error(`topics must be a list of Forgejo topics, not ${JSON.stringify(topics)}`);
  if (!Array.isArray(tags) || tags.some(tag => typeof tag?.name !== 'string')) throw new Error('tags must be a list of the repository\'s tags, [{name, sha}]');
  if (latest !== undefined && typeof latest !== 'string') throw new Error('latest must name a tag');
  const from = process.cwd(), named = process.env.CI_REPOSITORY;
  process.chdir(dir);
  process.env.CI_REPOSITORY = repository;
  try {
    if (capture('git', ['rev-parse', '--show-cdup']) !== '') throw new Error(`${dir} is inside a checkout, not its top: predict reads the checkout from its root`);
    return await predictHere({repository, topics, tags, latest});
  } finally {
    process.chdir(from);
    if (named === undefined) delete process.env.CI_REPOSITORY; else process.env.CI_REPOSITORY = named;
  }
}

const usage = 'usage: predict.mjs --dir <checkout> --repo <owner/name> --topics <topic,...> --tags <file> [--latest <tag>]';
export function parseArguments(args) {
  const flags = {'--dir': 'dir', '--repo': 'repository', '--topics': 'topics', '--tags': 'tags', '--latest': 'latest'};
  const change = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = flags[args[i]];
    if (!name || args[i + 1] === undefined || name in change) throw new Error(usage);
    change[name] = args[i + 1];
  }
  for (const name of ['dir', 'repository', 'topics', 'tags']) if (change[name] === undefined) throw new Error(`predict.mjs: --${name === 'repository' ? 'repo' : name} is required`);
  change.dir = path.resolve(change.dir);
  change.topics = change.topics.split(',').map(topic => topic.trim()).filter(Boolean);
  change.tags = JSON.parse(fs.readFileSync(path.resolve(change.tags), 'utf8'));
  return change;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${JSON.stringify(await predict(parseArguments(process.argv.slice(2))))}\n`);
}
