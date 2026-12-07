// pull-request check (ordos/pull-request) runs this from a repository's worktree before a push: the
// checks its suites' pull-request run would start for the commits since the default
// branch, through the same scripts. Each suite's ci.yml is read for its check jobs, their
// conditions and their commands, so nothing here lists what a suite runs; the repository's
// own workflows are read the same way, and each of their jobs runs or is named
// (own-workflows.mjs).
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import YAML from 'yaml';
import {capture, run, suites, templates} from './lib.mjs';
import {config, currentRepository} from './config.mjs';
import {currentTopics, localToken, readTopics} from './topics.mjs';
import {changed} from './inputs.mjs';
import {decide} from './decide.mjs';
import {worldOf} from './world.mjs';
import {runOwn} from './own-workflows.mjs';
import {condition, planJobs} from './plan-jobs.mjs';
export {condition} from './plan-jobs.mjs';
import {readToken, usesPackages} from './packages.mjs';
import {forgejoGitDependency} from './rust/environment.mjs';

// Check jobs a PC doesn't run; the pull request runs them.
export const ciOnly = {
  'cluster-service/check-image': 'builds and smoke-tests the container image',
  'cluster-service/check-smoke': "runs the rendered service on the runner's Docker",
  'web-app/check-image': 'builds and smoke-tests the container image',
  'release/check-build': 'builds every release target',
  'release/check-package': 'packages and signs the release',
  'tofu/check-plan': "plans against live state as CI's identity",
  'android/check-test-linux': 'needs the Android toolchain, which the suite installs on Linux runners',
};
// A test job runs on its own platform: Linux tests aren't run on Windows, nor the reverse.
const pinned = new Set(['test-linux', 'test-windows', 'service-test', 'parse-legacy']);

export function command(step) {
  const parts = step.run.trim().split(/\s+/);
  const node = parts[0] === 'node';
  const [script, ...args] = node ? parts.slice(1) : parts;
  if (!/^(?:\.\/)?_ci\/suites\/[\w/.-]+\.(?:mjs|ps1)$/.test(script) || node !== script.endsWith('.mjs') || args.some(a => !/^[\w-]+$/.test(a))) {
    throw new Error(`pull-request check can't run the step: ${step.run}`);
  }
  const file = path.join(templates, script.replace(/^(?:\.\/)?_ci\//, ''));
  if (node) return {file: process.execPath, args: [file, ...args]};
  return {file: /^powershell\b/.test(step.shell || '') ? 'powershell' : 'pwsh', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', file, ...args]};
}

// The jobs of a check job's matrix, when an output gives it (web-app's check-test, one per npm
// package): each one's values, which its steps' `${{ matrix.<key> }}` env reads. The output is
// the scope job's or the plan's, or either (MQ-12 expand).
export function matrixJobs(job, outputs) {
  if (job.strategy?.matrix === undefined) return [null];
  const sides = String(job.strategy.matrix).match(/^\$\{\{\s*fromJSON\((.*)\)\s*\}\}$/)?.[1].split('||').map(side => side.trim().match(/^(?:needs\.scope|github\.event\.plan)\.outputs\.([\w-]+)$/)?.[1]);
  const from = sides?.every(name => name && name === sides[0]) ? sides : null;
  if (!from) throw new Error(`pull-request check can't read the job matrix: ${job.strategy.matrix}`);
  const {include, ...axes} = JSON.parse(outputs[from[0]] || '{}');
  if (include && Object.keys(axes).length) throw new Error(`pull-request check can't read a matrix with both axes and include: ${outputs[from[0]]}`);
  if (include) return include;
  let jobs = [{}];
  for (const [key, values] of Object.entries(axes)) jobs = jobs.flatMap(partial => values.map(value => ({...partial, [key]: value})));
  return jobs;
}
const matrixEnv = (step, values) => Object.fromEntries(Object.entries(step.env || {}).flatMap(([key, value]) => {
  const name = String(value).match(/^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/)?.[1];
  return name && values ? [[key, String(values[name] ?? '')]] : [];
}));

// The suite's check jobs this change starts (decide.mjs's jobs, from plan-jobs.mjs), each with
// its commands or why a PC skips it.
export function plan(suite, outputs, cfg, platform = process.platform, started) {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, suite, 'ci.yml'), 'utf8'));
  started ??= planJobs(suite, outputs, workflow);
  const jobs = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    if (!id.startsWith('check-') || !started[id]) continue;
    const terms = condition(job.if);
    // A Windows job asks for windows-latest, or for the world's runner with windows-latest the fallback
    // (rust/ci.yml check-test-windows, PIPT-123); a matrix job's runner is its matrix's.
    const runsOn = String(job['runs-on']);
    const on = runsOn === 'windows-latest' || runsOn.endsWith("|| 'windows-latest' }}") ? 'win32' : 'linux';
    const services = job.steps.some(s => /suites\/services\.mjs start/.test(s.run || ''));
    if (ciOnly[`${suite}/${id}`]) { jobs.push({name: `${suite}/${id}`, skip: ciOnly[`${suite}/${id}`]}); continue; }
    for (const values of matrixJobs(job, outputs)) {
      const name = `${suite}/${id}${values && Object.keys(values).length ? ` (${Object.values(values).join(', ')})` : ''}`;
      if (terms.some(t => pinned.has(t.name)) && on !== platform) jobs.push({name, skip: `runs on ${job['runs-on']}`});
      else if (services && Object.keys(cfg.service || {}).length) jobs.push({name, skip: "its test services run on the runner's Docker network"});
      else jobs.push({name, steps: job.steps.filter(s => s.run).map(s => ({...command(s), env: matrixEnv(s, values), always: s.if === 'always()'}))});
    }
  }
  return jobs;
}

// The branch the pull request would go into: origin's default.
export function defaultBranch() {
  const head = capture('git', ['ls-remote', '--symref', 'origin', 'HEAD']).match(/^ref: refs\/heads\/(\S+)\s+HEAD/m);
  if (!head) throw new Error("origin doesn't name its default branch");
  return head[1];
}

// The commit the pull request would be compared with: where HEAD leaves the default branch.
export function base(branch = defaultBranch()) {
  run('git', ['fetch', '--quiet', 'origin', branch]);
  return capture('git', ['merge-base', 'HEAD', 'FETCH_HEAD']);
}

export async function check({platform = process.platform, branch, from} = {}) {
  if (!from) from = base(branch ??= defaultBranch());
  process.env.BASE = from;
  // The repository's topics, its suites among them, read from Forgejo with this PC's sign-in,
  // as the suite action reads them with the job's token in CI; the scripts below inherit them.
  // A repository Forgejo doesn't have carries none, so runs only the default suite.
  const repository = currentRepository();
  if (process.env.CI_TOPICS === undefined) process.env.CI_TOPICS = JSON.stringify(await readTopics(repository, {token: localToken(), missing: []}));
  // Every suite's outputs and the check jobs it starts, as its pull request's run would were no
  // pass recorded (decide.mjs).
  const root = capture('git', ['rev-parse', '--show-toplevel']);
  // The repository's world, read as the scope job reads it (world.mjs worldOf), so a world
  // member's check builds and tests nothing, as its pull request's CI doesn't (PIPT-107): without
  // it a member's check built and tested it cold (PIPT-126).
  // CI_WORLD, when set, says it instead (as CI_TOPICS does the topics), as a test sets it.
  const world = process.env.CI_WORLD ?? await worldOf(repository, {token: localToken()});
  const decided = await decide({dir: root, base: from, head: capture('git', ['rev-parse', 'HEAD']), repository, topics: currentTopics(), world});
  // npm packages from Forgejo, read with the token OpenBao signs for this PC, as CI reads
  // them with the job's own (packages.mjs).
  if (process.env.FORGEJO_PACKAGES_TOKEN === undefined && usesPackages()) process.env.FORGEJO_PACKAGES_TOKEN = await readToken();
  // A Rust crate on Forgejo (a git dependency in Cargo.lock), fetched with this PC's sign-in, as
  // CI fetches it with the pipeline's token (rust/environment.mjs).
  if (process.env.PRIVATE_GIT_TOKEN === undefined && forgejoGitDependency()) process.env.PRIVATE_GIT_TOKEN = localToken();
  const cfg = config();
  const failed = [], skipped = [];
  let ran = 0;
  for (const [suite, {outputs, jobs}] of Object.entries(decided.suites)) {
    for (const job of plan(suite, outputs, cfg, platform, jobs)) {
      if (job.skip) { skipped.push(`${job.name}: ${job.skip}`); continue; }
      console.log(`\n== ${job.name}`);
      ran++;
      let error;
      for (const step of job.steps) {
        if (error && !step.always) continue;
        try { run(step.file, step.args, {env: step.env}); } catch (e) { error ??= e; }
      }
      if (error) failed.push(`${job.name}: ${error.message}`);
    }
  }
  const own = runOwn({root, repository, base: from,
    branch: branch ?? 'main', files: changed(from), platform});
  ran += own.ran; failed.push(...own.failed); skipped.push(...own.skipped);
  console.log(`\npull-request check: ${ran} check job(s) ran${failed.length ? `, ${failed.length} failed` : ', all passed'}.`);
  for (const line of failed) console.log(`  failed  ${line}`);
  for (const line of skipped) console.log(`  on the PR only  ${line}`);
  if (failed.length) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await check();
