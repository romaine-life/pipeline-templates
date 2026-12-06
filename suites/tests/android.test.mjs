import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {suites, run} from '../lib.mjs';
import {appVersion, certificatePin, apkName} from '../android/app.mjs';
import {signApk, signerCertificates} from '../android/sign.mjs';
import {releasePlan} from '../release/plan.mjs';
import {releaseScope} from '../release.mjs';
import {resolve} from '../topics.mjs';
import {carriedTopics} from './repo-topics.mjs';

const pin = '8D:36:0C:38:CF:53:3F:D8:02:74:C4:DA:F0:A4:46:8B:27:2E:96:4B:81:C5:67:9C:6E:95:C9:CD:C7:B2:9B:CB';
const hex = pin.replaceAll(':', '').toLowerCase();

function inTemp(prefix, body) {
  const cwd = process.cwd(), dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)), oldEnv = {...process.env}, originalFetch = globalThis.fetch;
  return (async () => {
    try { process.chdir(dir); return await body(dir); }
    finally {
      globalThis.fetch = originalFetch; process.chdir(cwd);
      for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
      Object.assign(process.env, oldEnv); fs.rmSync(dir, {recursive: true, force: true});
    }
  })();
}

test('an Android release numbers its app from the tag, each release installing over the last', () => {
  assert.deepEqual(appVersion('v0.1.5'), {name: '0.1.5', code: 1005});
  assert.deepEqual(appVersion('v1.2.30.0'), {name: '1.2.30.0', code: 1002030});
  assert.ok(appVersion('v0.2.0').code > appVersion('v0.1.999').code);
  for (const tag of ['', 'v0.1', '0.1.5', 'v0.1.5-rc1', 'v0.1000.0']) assert.throws(() => appVersion(tag), /vMAJOR\.MINOR\.PATCH|versionCode/, tag);
});

test('the release-android topic builds one Android part on Linux', () => {
  const plan = releasePlan(resolve({suites: ['release']}, ['release-android'], 'nelsong6/lights-phone'));
  assert.deepEqual(plan.matrix.include.map(part => [part.id, part.toolchain, part.runner]), [['android', 'android', 'ubuntu-latest']]);
  assert.equal(plan.local, true);
  assert.deepEqual(plan.external, []);
  assert.equal(apkName('nelsong6/lights-phone'), 'lights-phone.apk');
});

test("the repository pins its release certificate, colons and case aside", () => inTemp('android-pin-', () => {
  assert.throws(() => certificatePin(), /release\/apk-certificate\.sha256 is missing/);
  fs.mkdirSync('release');
  fs.writeFileSync('release/apk-certificate.sha256', 'not a digest\n');
  assert.throws(() => certificatePin(), /holds no SHA-256/);
  fs.writeFileSync('release/apk-certificate.sha256', `${pin}\n`);
  assert.equal(certificatePin(), hex);
}));

test("apksigner's verify output names each signer's certificate", () => {
  const text = `Signer #1 certificate DN: CN=lights-phone\nSigner #1 certificate SHA-256 digest: ${hex}\nSigner #1 certificate SHA-1 digest: 0123\n`;
  assert.deepEqual(signerCertificates(text), [hex]);
  assert.deepEqual(signerCertificates('DOES NOT VERIFY\n'), []);
});

// A key in OpenBao whose certificate isn't the pinned one would sign an APK the phone refuses
// as an update; the release fails before it signs anything.
test("a signing key that isn't the pinned certificate's fails the release before signing", () => inTemp('android-sign-', async () => {
  process.env.GITHUB_REPOSITORY = 'nelsong6/lights-phone';
  fs.mkdirSync('release'); fs.mkdirSync('dist');
  fs.writeFileSync('release/apk-certificate.sha256', `${pin}\n`);
  await assert.rejects(signApk({app: 'lights-phone', read: async () => assert.fail('no key is read without an APK')}), /dist\/lights-phone\.apk isn't in the release|dist\\lights-phone\.apk isn't in the release/);
  fs.writeFileSync('dist/lights-phone.apk', 'apk');
  let asked;
  await assert.rejects(signApk({app: 'lights-phone', read: async app => { asked = app; return {cert_sha256: '00'.repeat(32)}; }}), /names certificate 0{64}, not the one the repository pins/);
  assert.equal(asked, 'lights-phone');
}));

test("the merge's finalize signs an Android release's APK after the archives and before staging", () => {
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'release/ci.yml'), 'utf8'));
  const steps = workflow.jobs.finalize.steps, at = run => steps.findIndex(step => step.run === run);
  const sign = at('node _ci/suites/android/sign.mjs');
  assert.ok(at('node _ci/suites/release/sign-linux.mjs') < sign && sign < at('node _ci/suites/release/protocol.mjs stage'));
  assert.match(steps[sign].if, /^!inputs\.release-tag && needs\.scope\.outputs\.has-local == 'true' && needs\.scope\.outputs\.assets-from == '' && contains\(needs\.scope\.outputs\.matrix, '"toolchain":"android"'\)$/);
  assert.ok(JSON.stringify({include: [{id: 'android', toolchain: 'android'}]}).includes('"toolchain":"android"'));
  // Its OpenBao sign-in is the job's own identity.
  assert.equal(workflow.jobs.finalize['enable-openid-connect'], true);
  // Nothing on a pull request reads the key.
  assert.equal(workflow.jobs['check-package'].steps.some(step => /android\/sign/.test(step.run || '')), false);
});

// shows-phone joined the release suite with its README alone: its merges cut no release until
// its app is there, and then the first one does.
test('a repository with no release yet releases once it holds something its release reads', () => inTemp('release-first-', async () => {
  carriedTopics({suites: ['release'], release: {toolchains: ['android']}}, 'test/first');
  const commit = () => { run('git', ['add', '-A']); run('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'x']); };
  run('git', ['init', '-q', '-b', 'main']);
  fs.writeFileSync('README.md', '# First\n'); commit();
  // The step's outputs file is outside the repository, as a runner's is.
  const outputs = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'release-first-outputs-')), 'outputs');
  Object.assign(process.env, {GITHUB_EVENT_NAME: 'push', GITHUB_SERVER_URL: 'https://forgejo.romaine.life', GITHUB_REPOSITORY: 'test/first', TOKEN: 't', GITHUB_OUTPUT: outputs});
  globalThis.fetch = async () => new Response('{}', {status: 404});
  const build = async () => { fs.writeFileSync(outputs, ''); await releaseScope('release'); return /build=true/.test(fs.readFileSync(outputs, 'utf8')); };
  assert.equal(await build(), false);
  fs.mkdirSync('app'); fs.writeFileSync('app/build.gradle.kts', 'plugins {}\n'); commit();
  assert.equal(await build(), true);
}));

// The android suite runs the tests (PIPT-36's precedent): a merge that changes only an app's
// tests cuts no release, and its tests run on Linux, where the toolchain is.
test("an Android app's tests are the android suite's, on Linux, and no release input", async () => {
  const {validate} = await import('../config.mjs');
  const {input} = await import('../input-patterns.mjs');
  validate({suites: ['android', 'release'], topics: ['release-android']}, 'nelsong6/lights-phone');
  assert.throws(() => validate({suites: ['android', 'release'], topics: ['android-test-windows', 'release-android']}, 'nelsong6/lights-phone'), /android tests run on Linux/);
  for (const file of ['app/src/test/kotlin/life/romaine/lights/JwtTest.kt', 'app/src/androidTest/kotlin/Probe.kt']) assert.equal(input(file, 'release.build'), false, file);
  for (const file of ['app/src/main/kotlin/life/romaine/lights/Jwt.kt', 'app/build.gradle.kts', 'release/apk-certificate.sha256']) assert.equal(input(file, 'release.build'), true, file);
  assert.equal(input('app/src/test/kotlin/life/romaine/lights/JwtTest.kt', 'android.test'), true);
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'android/ci.yml'), 'utf8'));
  assert.deepEqual(Object.keys(workflow.jobs), ['scope', 'check-test-linux', 'reused-checks']);
  assert.ok(workflow.jobs['check-test-linux'].steps.some(step => step.run === 'node _ci/suites/android/test.mjs'));
});

test("the android suite's test check is its Linux job, whose pass a later run reuses", async () => {
  const {checkVariants, nativeJob} = await import('../fingerprints.mjs');
  assert.deepEqual(checkVariants('android', {}).map(variant => variant.key), ['android.test/ubuntu-latest']);
  assert.equal(nativeJob('android.test', 'ubuntu-latest'), 'check-test-linux');
});
