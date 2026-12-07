// The group test's plan (default/group.yml; RLMQ-6, ATT-55): a library's change tested with
// everything downstream of it before it lands, in one run for every language. anvil (merge-queue)
// reads the group from its graph and dispatches the run on the tested pull request's head branch.
// This plan checks the group and the dispatch, and says which language's jobs run on which
// platform: the Go jobs run go/group.mjs, the Rust jobs rust/group.mjs, each over its own entries.
//
// group.mjs plan   validate the group; which platforms test which members (job outputs), and the
//                  members' images a world batch builds (cluster-service/world-image.mjs), and
//                  the root's release parts it builds (release/world-release.mjs)
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {output, suiteCommit} from '../lib.mjs';
import {tofuVersion} from '../conventions.mjs';
import {checkDispatch, describe, parseGroup, planGroup, platforms} from '../go/group.mjs';
import {planRust} from '../rust/group.mjs';
import {planOutputs as imageOutputs} from '../cluster-service/world-image.mjs';
import {planRelease} from '../release/world-release.mjs';
import {describeWorld, forgejoDefaultHead, forgejoLock, forgejoRootTree, forgejoTopics, isWorldBatch, lockMoved, planWorld, previousCommits, rootChanged, rootInputs, worldOutputs} from '../rust/world.mjs';
import {forgejoBaseFile, forgejoBaseLock, forgejoManifests, requireLinks} from '../rust/lock-links.mjs';
import {forgejoBaseList, listFile, requireList} from '../rust/crates.mjs';
import fs from 'node:fs';

// The plan's outputs: per language and platform whether its job runs, and what the Go and Rust
// jobs set up before testing (OpenTofu, Linux test services). A world batch's members (world,
// rust/world.mjs) are tested in the Rust jobs too, and go to them as the world output.
export function planOutputs(group, world = null) {
  const go = planGroup(group), rust = planRust(group), outputs = {sha: group.sha};
  for (const name of platforms) {
    outputs[`go-${name}`] = go[name].members.length > 0;
    outputs[`rust-${name}`] = rust[name].members.length > 0;
    outputs[`tofu-${name}`] = go[name].tofu;
    outputs[`cargo-${name}`] = go[name].cargo;
  }
  outputs['go-services'] = Object.keys(go.linux.services).length > 0;
  outputs['rust-services'] = Object.keys(rust.linux.services).length > 0;
  outputs.tofu = tofuVersion;
  return {go, rust, outputs: {...worldOutputs(outputs, world), world: world ? JSON.stringify(world) : ''}};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command] = process.argv.slice(2);
  if (command !== 'plan') throw new Error('group.mjs plan');
  const group = parseGroup(process.env.GROUP ?? '');
  checkDispatch(group);
  // A world batch (anvil's build of its root, ordos) also tests the members it changes and those
  // depending on them (rust/world.mjs, PIPT-108): read from the root's lock in this checkout, the
  // batch commit, and each member's own lock and topics, read with the job's read token.
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  const batch = isWorldBatch(group, read('Cargo.toml'));
  // A world batch's lock is refused, before anything compiles, where it links a package and its
  // dependency to two versions of a crate that one would serve (rust/lock-links.mjs, PIPT-130);
  // only a link the batch makes is judged, against the lock main holds under the batch commit.
  const baseLock = batch ? await forgejoBaseLock(process.env.READ_TOKEN)(group.repo, group.sha) : null;
  if (batch) await requireLinks(read('Cargo.lock') ?? '', {manifests: forgejoManifests(process.env.READ_TOKEN), local: [{path: 'Cargo.toml', text: read('Cargo.toml')}], baseLock});
  // The world's crate list (rust/crates.mjs, ORD-128), where the root holds one: valid, its held
  // lines only shrinking, and the lock agreeing with it; what the batch moves in it is said.
  if (batch && read(listFile) !== null) requireList(read(listFile), read('Cargo.lock') ?? '', {baseList: await forgejoBaseList(process.env.READ_TOKEN)(group.repo, group.sha)});
  const world = batch ? await planWorld(group, read('Cargo.lock') ?? '', forgejoTopics(process.env.READ_TOKEN), undefined, forgejoLock(process.env.READ_TOKEN), {testAll: process.env.WORLD_TEST_ALL?.trim() || null}) : null;
  // Whether the batch changes the root's own code, which decides whether the test job builds the
  // root as well as the release job (rust/world.mjs rootChanged, PIPT-137).
  if (world) world.root = await rootChanged(group.repo, group.sha, {treeOf: forgejoRootTree(process.env.READ_TOKEN), headOf: forgejoDefaultHead(process.env.READ_TOKEN)});
  // What the batch changed, which each build job's cost report weighs its compiling against
  // (rust/measure.mjs, ORD-126): each changed member's commit before it, and the outside crates the
  // lock moved. The test job also tests by it: a member only when the batch changes a file its
  // build reads (rust/world.mjs narrowWorld, ORD-127).
  if (world) {
    previousCommits(world, baseLock);
    world.moved = lockMoved(baseLock, read('Cargo.lock') ?? '').slice(0, 100);
  }
  // And whether it changes the root's settings or the lock beyond what every landing moves (its
  // version, its members' commits): with neither, nor a member file a build reads, the release
  // builds nothing (rust/world-sources.mjs releaseChanged, ORD-127).
  if (world) world.rootInputs = rootInputs({manifest: read('Cargo.toml') ?? '', baseManifest: await forgejoBaseFile(process.env.READ_TOKEN)(group.repo, group.sha, 'Cargo.toml'), lock: read('Cargo.lock') ?? '', baseLock});
  const {go, rust, outputs} = planOutputs(group, world);
  console.log('Go:');
  describe(group, go);
  console.log('Rust:');
  describe(group, rust);
  if (world) describeWorld(world);
  output('suite-sha', suiteCommit());
  for (const [name, value] of Object.entries(outputs)) output(name, value);
  output('images', imageOutputs(group, process.env.PR).images);
  // A world batch builds its root's release once, at the commit and tag it lands (PIPT-114).
  const release = world ? planRelease(group, process.env.PR) : {matrix: ''};
  output('release', release.matrix);
  output('release-tag', release.tag ?? '');
}
