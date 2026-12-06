import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildJobs, childEnvironment, parallelism, suites, templates} from '../lib.mjs';

// A CI job's build parallelism is its runner's (PIPT-118): nelsonpc's runner sets these to 4,
// upstairspc's and the cluster's set none. A suite that set one would override the runner.
test('no suite workflow or the suite action sets a job count', () => {
  const files = [path.join(templates, 'actions', 'suite', 'action.yml')];
  for (const dir of fs.readdirSync(suites, {withFileTypes: true}).filter(entry => entry.isDirectory()))
    for (const file of fs.readdirSync(path.join(suites, dir.name)).filter(name => name.endsWith('.yml'))) files.push(path.join(suites, dir.name, file));
  assert.ok(files.length > 10, `found ${files.length} workflows`);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const name of parallelism) assert.ok(!text.includes(name), `${path.relative(templates, file)} sets ${name}`);
  }
});

const withEnv = (env, body) => {
  const saved = {...process.env};
  for (const name of ['GITHUB_ACTIONS', ...parallelism]) delete process.env[name];
  Object.assign(process.env, env);
  try { return body(); } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
};

test("in CI a child's job counts are the runner's", () => {
  withEnv({GITHUB_ACTIONS: 'true'}, () => {
    const child = childEnvironment();
    for (const name of parallelism) assert.equal(child[name], undefined, name);
    assert.equal(buildJobs(), String(os.availableParallelism()));
  });
  withEnv({GITHUB_ACTIONS: 'true', CARGO_BUILD_JOBS: '4', CMAKE_BUILD_PARALLEL_LEVEL: '4'}, () => {
    assert.equal(childEnvironment().CARGO_BUILD_JOBS, '4');
    assert.equal(buildJobs(), '4');
  });
});

test('outside CI every build tool is held to 4 unless the environment says otherwise', () => {
  withEnv({}, () => {
    const child = childEnvironment();
    for (const name of parallelism) assert.equal(child[name], '4', name);
    assert.equal(buildJobs(), '4');
    assert.equal(childEnvironment({CARGO_BUILD_JOBS: '8'}).CARGO_BUILD_JOBS, '8');
  });
});
