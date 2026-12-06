// The group test's plan (default/group.yml; RLMQ-6, ATT-55): a library's change tested with
// everything downstream of it before it lands, in one run for every language. anvil (merge-queue)
// reads the group from its graph and dispatches the run on the tested pull request's head branch.
// This plan checks the group and the dispatch, and says which language's jobs run on which
// platform: the Go jobs run go/group.mjs, the Rust jobs rust/group.mjs, each over its own entries.
//
// group.mjs plan   validate the group; which platforms test which members (job outputs), and the
//                  members' images a world batch builds (cluster-service/world-image.mjs)
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {output, suiteCommit} from '../lib.mjs';
import {tofuVersion} from '../conventions.mjs';
import {checkDispatch, describe, parseGroup, planGroup, platforms} from '../go/group.mjs';
import {planRust} from '../rust/group.mjs';
import {planOutputs as imageOutputs} from '../cluster-service/world-image.mjs';

// The plan's outputs: per language and platform whether its job runs, and what the Go and Rust
// jobs set up before testing (OpenTofu, Linux test services).
export function planOutputs(group) {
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
  return {go, rust, outputs};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command] = process.argv.slice(2);
  if (command !== 'plan') throw new Error('group.mjs plan');
  const group = parseGroup(process.env.GROUP ?? '');
  checkDispatch(group);
  const {go, rust, outputs} = planOutputs(group);
  console.log('Go:');
  describe(group, go);
  console.log('Rust:');
  describe(group, rust);
  output('suite-sha', suiteCommit());
  for (const [name, value] of Object.entries(outputs)) output(name, value);
  output('images', imageOutputs(group, process.env.PR).images);
}
