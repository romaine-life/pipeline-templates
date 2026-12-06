// Whether a release run ends at its complete draft and leaves publishing and delivery to a
// landing's batch (MQ-11, anvil stage 6b): a library change that lands releases every app that
// uses it, and anvil delivers them together, once every release run has ended, through
// pipeline-templates' deliver.yml (release/deliver.mjs batch), so each PC installs the batch in one
// at-update pass rather than one per app.
//
// A run batches only when all of these hold; otherwise it publishes and delivers as it always has:
// - its commit is one anvil pushed from a landing's plan: its trailer `Anvil-Prebuilt:`;
// - anvil holds its delivery: the commit's newest `merge-queue / delivery` status is merge-queue's
//   own, and pending (anvil posts it on each app commit it pushes);
// - the batch's delivery does everything its publishing would: the release is an app's, with no
//   joined image (deployed by deploy-image), no released.yml (the repository's own workflow), no
//   npm package (published, then taken up) and no OpenTofu provider (published to Artifact
//   Keeper), whose steps only release.mjs publish runs; and no external part, whose build.yml
//   completes the release in a callback run of its own after this one has ended.
//
// The contract with anvil: while the commit's `merge-queue / delivery` is pending, any run of it
// ends as a draft, a rerun included, by design: the batch delivers it. anvil sets the status to
// success or failure when the batch's deliver.yml run ends, so a run after that (a rerun of a
// failed release, a dispatch) publishes and delivers itself as it always has.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {api, capture, output, request} from '../lib.mjs';
import {config, currentRepository} from '../config.mjs';
import {ownPackage} from '../packages.mjs';
import {released} from '../release.mjs';
import {releasePlan} from './plan.mjs';

export const trailer = 'Anvil-Prebuilt';
export const context = 'merge-queue / delivery';
export const creator = 'merge-queue';
// anvil's names after the rename (MQ-41), read beside merge-queue's until it writes only them.
export const contexts = [context, 'anvil / delivery'];
export const creators = [creator, 'anvil'];

// The commit's trailer values for Anvil-Prebuilt (git's own reading of its trailers).
export function hasTrailer(ref = 'HEAD') {
  try { return capture('git', ['log', '-1', `--format=%(trailers:key=${trailer},valueonly)`, ref]).trim() !== ''; }
  catch { return false; }
}

// The newest status of a context (or of any of several) on a commit, every page read.
export async function newestStatus(sha, name, {get = request, url = api()} = {}) {
  const names = [].concat(name);
  let newest = null;
  const seen = new Set();
  for (let page = 1; ; page++) {
    const statuses = await get(`${url}/statuses/${sha}?limit=50&page=${page}`);
    for (const status of statuses) if (names.includes(status.context) && (!newest || status.id > newest.id)) newest = status;
    const fresh = statuses.filter(status => !seen.has(status.id));
    for (const status of fresh) seen.add(status.id);
    if (statuses.length < 50 || !fresh.length) return newest;
  }
}

// What the release is, in the checkout: why its batch's delivery couldn't do its publishing, or
// null when it can.
export function unbatchable(cfg, {plan = releasePlan(cfg), exists = fs.existsSync, owner = currentRepository().split('/')[0], npm = () => ownPackage(owner)} = {}) {
  if (!plan.app) return "it isn't an app's release";
  if (plan.image) return `it joins a ${plan.image} image, which its own run deploys`;
  if (plan.external?.length) return `it has external parts (${plan.external.map(part => part.id).join(', ')}), whose callback run completes and delivers it`;
  if (exists(released)) return `its ${released} runs once it is published`;
  if (cfg.release?.tofuProvider) return 'it publishes an OpenTofu provider';
  if (npm()) return 'it publishes an npm package';
  return null;
}

// The decision, said in the log either way.
export async function decide({sha = process.env.GITHUB_SHA, cfg = config(), trailed = hasTrailer, get, url, log = console.log, ...kinds} = {}) {
  if (!trailed()) { log(`${sha} names no prebuild (no ${trailer} trailer): publishing and delivering here`); return false; }
  const why = unbatchable(cfg, kinds);
  if (why) { log(`Publishing and delivering here: ${why}`); return false; }
  const status = await newestStatus(sha, contexts, {get, url});
  if (!status) { log(`No ${context} status on ${sha}: publishing and delivering here`); return false; }
  if (!creators.includes(status.creator?.login)) { log(`The ${context} status on ${sha} isn't ${creator}'s: publishing and delivering here`); return false; }
  if (status.status !== 'pending') { log(`The ${context} status on ${sha} is ${status.status}, not pending: publishing and delivering here`); return false; }
  log(`${creator} holds this release's delivery (${context} pending): the release stays a complete draft, and its landing's batch publishes and delivers it`);
  return true;
}

// A decision that fails publishes and delivers here, as every release did before.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let batch = false;
  try { batch = await decide(); }
  catch (error) { console.log(`::warning::Deciding whether a batch delivers this release failed, so it publishes and delivers here: ${error.message}`); }
  output('batch', batch);
}
