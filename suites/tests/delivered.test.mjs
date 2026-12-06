import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {delivered} from '../delivered.mjs';

// What each push suite's job says it delivered (SO-4, PIPT-94): suite, job, kind, the version it
// names, and the step it follows: the work, or the decision that there is none. strip-owner
// reads exactly these; no other job sets the output.
const version = '${{ steps.version.outputs.version }}';
const expected = {
  tofu: {
    scope: ['none', undefined, 'scope'],
    apply: ['applied', undefined, 'node _ci/suites/tofu/apply.mjs'],
  },
  docs: {
    scope: ['none', undefined, 'release'],
    release: ['published', version, 'node _ci/suites/release.mjs publish'],
  },
  'cluster-service': {
    scope: ['none', undefined, 'release'],
    publish: ['published', version, 'node _ci/suites/cluster-service/pin.mjs'],
  },
  'web-app': {
    scope: ['none', undefined, 'release'],
    publish: ['published', version, 'node _ci/suites/cluster-service/pin.mjs web'],
    'publish-static': ['published', version, 'node _ci/suites/release.mjs publish'],
  },
  release: {
    scope: ['none', undefined, 'release'],
    module: ['published', version, 'node _ci/suites/release.mjs publish'],
    reserve: ['none', undefined, 'node _ci/suites/release/protocol.mjs dispatch'],
    finalize: ['drafted', '${{ steps.complete.outputs.tag }}', 'batch'],
    publish: ['published', '${{ needs.finalize.outputs.tag }}', 'node _ci/suites/release.mjs publish'],
  },
};
// The steps that publish or apply: a job running one delivers something, so it must say so.
const delivering = /^node _ci\/suites\/(release\.mjs (publish|image)|tofu\/apply\.mjs)$/;
const workflows = () => fs.readdirSync(suites, {withFileTypes: true})
  .filter(dir => dir.isDirectory() && !['tests', 'node_modules'].includes(dir.name))
  .flatMap(dir => fs.readdirSync(path.join(suites, dir.name)).filter(file => file.endsWith('.yml'))
    .map(file => [dir.name, file, YAML.parse(fs.readFileSync(path.join(suites, dir.name, file), 'utf8'))]));
const jobsOf = suite => YAML.parse(fs.readFileSync(path.join(suites, suite, 'ci.yml'), 'utf8')).jobs;

// A job's or step's condition, as Actions reads it on a run of the default branch: each job's
// or step's output by its name (a scope step's and the scope job's are the same value), each
// job's result as <job>.result. A name the case doesn't give fails, so every input is chosen.
function holds(expression, values) {
  const js = expression
    .replaceAll("github.ref == format('refs/heads/{0}', github.event.repository.default_branch)", 'true')
    .replace(/\balways\(\)/g, 'true').replace(/\bcancelled\(\)/g, 'false')
    .replace(/\bgithub\.event_name\b/g, 'v.event').replace(/\binputs\.release-tag\b/g, "''").replace(/\bgithub\.event\.plan\b/g, "''")
    .replace(/\b(?:needs|steps)\.([\w-]+)\.(?:outputs\.([\w-]+)|result)\b/g, (_, job, name) => `v[${JSON.stringify(name || `${job}.result`)}]`)
    .replace(/ == /g, ' === ').replace(/ != /g, ' !== ');
  const v = new Proxy(values, {get: (target, key) => { if (!(key in target)) throw new Error(`${expression}: no value for ${String(key)}`); return target[key]; }});
  return Boolean(new Function('v', `return (${js});`)(v));
}
// Every combination of the given values.
const combinations = spec => Object.entries(spec).reduce((all, [key, options]) => all.flatMap(c => options.map(o => ({...c, [key]: o}))), [{}]);
const bool = ['true', 'false'];
const step = (job, id) => job.steps.find(entry => entry.id === id);

test('delivered is applied or none, or published or drafted with the version', () => {
  assert.equal(delivered('applied'), 'applied');
  assert.equal(delivered('none'), 'none');
  assert.equal(delivered('published', 'v0.1.32'), 'published v0.1.32');
  assert.equal(delivered('drafted', 'v1.25.4.0'), 'drafted v1.25.4.0');
  for (const kind of ['applied', 'none']) assert.throws(() => delivered(kind, 'v1'), /no version/);
  for (const kind of ['published', 'drafted']) for (const tag of ['', 'v1 2', 'v1\nx']) assert.throws(() => delivered(kind, tag), /needs the version/);
  for (const kind of ['', 'deployed', 'skipped', 'Published']) assert.throws(() => delivered(kind, 'v1'), /delivered is one of/);
});

test('the step writes the output and says it in the log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivered-')), file = path.join(dir, 'output');
  try {
    fs.writeFileSync(file, '');
    const script = path.join(suites, 'delivered.mjs');
    const log = execFileSync(process.execPath, [script, 'published'], {env: {...process.env, GITHUB_OUTPUT: file, VERSION: 'v0.3.7'}, encoding: 'utf8'});
    assert.equal(log, 'delivered=published v0.3.7\n');
    assert.equal(fs.readFileSync(file, 'utf8'), 'delivered=published v0.3.7\n');
    // A missing version fails the step, so the job fails and reports no output.
    assert.throws(() => execFileSync(process.execPath, [script, 'published'], {env: {...process.env, GITHUB_OUTPUT: file, VERSION: ''}, stdio: 'pipe'}));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('each push suite job that does the work or decides there is none says so, last, and no other job does', () => {
  const seen = [];
  for (const [suite, file, workflow] of workflows()) for (const [name, job] of Object.entries(workflow.jobs)) {
    const steps = job.steps || [], index = steps.findIndex(entry => entry.id === 'delivered');
    const want = file === 'ci.yml' ? expected[suite]?.[name] : undefined;
    if (!want) {
      assert.equal(index, -1, `${suite}/${file} ${name} sets delivered`);
      assert.equal(job.outputs?.delivered, undefined, `${suite}/${file} ${name} declares delivered`);
      assert.equal(steps.some(entry => delivering.test(entry.run || '')), false, `${suite}/${file} ${name} publishes or applies without saying what it delivered`);
      continue;
    }
    seen.push(`${suite}/${name}`);
    const [kind, tag, after] = want, own = steps[index];
    assert.equal(own.run, `node _ci/suites/delivered.mjs ${kind}`, `${suite}/${name}`);
    assert.equal(own.env?.VERSION, tag, `${suite}/${name}`);
    assert.equal(job.outputs.delivered, '${{ steps.delivered.outputs.delivered }}', `${suite}/${name}`);
    assert.equal(job['runs-on'], 'ubuntu-latest', `${suite}/${name}`);
    // Only after the work or the decision, and only once it succeeded: every later step runs
    // on a failure alone, and the step itself never runs past one.
    assert.ok(steps.slice(index + 1).every(later => later.if === 'failure()'), `${suite}/${name}: delivered is its last step`);
    assert.ok(steps.slice(0, index).some(earlier => earlier.id === after || earlier.run === after), `${suite}/${name}: delivered follows ${after}`);
    assert.equal(/always\(\)|failure\(\)|cancelled\(\)/.test(own.if || ''), false, `${suite}/${name}: delivered runs only on success`);
  }
  assert.deepEqual(seen.sort(), Object.entries(expected).flatMap(([suite, jobs]) => Object.keys(jobs).map(job => `${suite}/${job}`)).sort());
});

// Exactly one outcome a push run: none from the deciding job, or a job that does the work.
function exactlyOne(none, workers, cases, label) {
  for (const values of cases) {
    const push = {...values, event: 'push'}, count = [none, ...workers].filter(expression => holds(expression, push)).length;
    assert.equal(count, 1, `${label} ${JSON.stringify(values)}: ${count} outcomes`);
    // A pull request's run decides and delivers nothing.
    const pr = {...values, event: 'pull_request'};
    assert.equal([none, ...workers].some(expression => holds(expression, pr)), false, `${label} ${JSON.stringify(values)} on a pull request`);
  }
}

test("every suite's push run reports exactly one outcome, whatever its scope decided", () => {
  const scoped = (suite, workers, spec, keep = () => true) => {
    const jobs = jobsOf(suite);
    exactlyOne(step(jobs.scope, 'delivered').if, workers.map(name => jobs[name].if), combinations(spec).filter(keep), suite);
  };
  scoped('tofu', ['apply'], {apply: bool});
  scoped('docs', ['release'], {'source-release': bool, build: bool});
  scoped('cluster-service', ['publish'], {build: bool, 'joined-image': ['', 'cluster']});
  // web-static beside web-image fails the suite's config (config.mjs), so it never runs.
  scoped('web-app', ['publish', 'publish-static'], {build: bool, 'has-image': bool, 'static-app': bool, 'joined-image': ['', 'web']},
    values => !(values['has-image'] === 'true' && values['static-app'] === 'true'));
  // The release's scope decides none, or hands the run to module or reserve.
  scoped('release', ['module', 'reserve'], {build: bool, module: bool});
});

test("a release run that reserve hands on reaches exactly one outcome", () => {
  const jobs = jobsOf('release');
  // After reserve: none, or the run goes on to build and finalize.
  // A release whose manifest alone changed carries the last one's files (assets-from), and reserve
  // looks for no prior run.
  for (const values of combinations({published: bool, 'has-local': bool, 'prior-run': ['', '7'], 'assets-from': ['', 'v0.1.0']}).filter(v => (v.published === 'false' || v['prior-run'] === '') && (v['assets-from'] === '' || v['prior-run'] === ''))) {
    const run = {...values, event: 'push', 'scope.result': 'success', 'reserve.result': 'success'};
    const builds = holds(jobs.build.if, run), on = builds || holds(jobs.finalize.if, {...run, 'build.result': builds ? 'success' : 'skipped'});
    assert.notEqual(holds(step(jobs.reserve, 'delivered').if, run), on, `reserve ${JSON.stringify(values)}`);
  }
  // After finalize: drafted, or publish.
  for (const values of combinations({ready: bool, batch: ['', 'true', 'false']}).filter(v => v.ready === 'true' || v.batch === '')) {
    const run = {...values, event: 'push'};
    assert.notEqual(holds(step(jobs.finalize, 'delivered').if, run), holds(jobs.publish.if, run), `finalize ${JSON.stringify(values)}`);
  }
  // A callback run's scope decides nothing: its finalize does.
  assert.equal(holds(step(jobs.scope, 'delivered').if.replace('!inputs.release-tag', "!'v1.2.3'"), {event: 'workflow_dispatch', build: 'false'}), false);
});
