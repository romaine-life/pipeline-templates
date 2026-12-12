import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {installPiece, readReport, toolchainPin} from '../c/ammon.mjs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import os from 'node:os';
import {tar} from '../tools.mjs';
import {ammonHomeName, costLines, costReport, ownSources, sanitizerEnv, testKey, toolsKey} from '../c/test.mjs';
import {buildInputs} from '../build-inputs.mjs';
import {relevant} from '../input-patterns.mjs';
import fs from 'node:fs';
import YAML from 'yaml';
import {resolve} from '../topics.mjs';
import {checkVariants, nativeJob} from '../fingerprints.mjs';
import {testJobs} from '../inputs.mjs';
import {suites} from '../lib.mjs';
import {testToolDefs} from '../conventions.mjs';

// Ammon's toolchain.pin as it holds the pin (romaine-life/ammon 594e09b), shortened.
const pinText = `# Ammon's pinned toolchain.
# name     the release

# Windows: llvm-mingw 20261117.
windows name llvm-mingw-20261117-ucrt-x86_64
windows archive llvm-mingw-20261117-ucrt-x86_64.zip
windows url https://artifacts.home.romaine.life/general/github/mstorsjo/llvm-mingw/releases/download/20261117/llvm-mingw-20261117-ucrt-x86_64.zip
windows sha256 4d002e330a0f703625aa5ccbc37e96f8f824413e163bfc7336774aabd2c3a412
windows runtime x86_64-w64-mingw32/bin

linux name LLVM-23.1.6-Linux-X64
linux archive LLVM-23.1.6-Linux-X64.tar.xz
linux url https://artifacts.home.romaine.life/general/github/llvm/llvm-project/releases/download/llvmorg-23.1.6/LLVM-23.1.6-Linux-X64.tar.xz
linux sha256 bd4d1c434ff69ef06d19e7934c04708da677e5f2eb51f5bcf052ab91818f0094
linux runtime lib
`;

test("the toolchain's pin is read from Ammon's toolchain.pin, one per platform", () => {
  const win = toolchainPin(pinText, 'win32'), linux = toolchainPin(pinText.replaceAll('\n', '\r\n'), 'linux');
  assert.equal(win.name, 'llvm-mingw-20261117-ucrt-x86_64');
  assert.equal(win.url, 'https://artifacts.home.romaine.life/general/github/mstorsjo/llvm-mingw/releases/download/20261117/llvm-mingw-20261117-ucrt-x86_64.zip');
  assert.equal(win.runtime, 'x86_64-w64-mingw32/bin');
  assert.equal(linux.archive, 'LLVM-23.1.6-Linux-X64.tar.xz');
  assert.equal(linux.sha256, 'bd4d1c434ff69ef06d19e7934c04708da677e5f2eb51f5bcf052ab91818f0094');
  // A pin that isn't through Artifact Keeper, lacks a field or a SHA-256, or has a line it can't read is refused.
  assert.throws(() => toolchainPin(pinText.replaceAll('https://artifacts.home.romaine.life/general/github/', 'https://github.com/'), 'linux'), /Artifact Keeper/);
  assert.throws(() => toolchainPin(pinText.replace(/linux sha256 \S+/, 'linux sha256 x'), 'linux'), /SHA-256/);
  assert.throws(() => toolchainPin(pinText.replace(/linux runtime lib\n/, ''), 'linux'), /no linux runtime/);
  assert.throws(() => toolchainPin(`${pinText}linux name two words\n`, 'linux'), /<os> <field> <value>/);
  assert.equal(win.libclang, null);
});

// Ammon v0.1.9's Windows libclang piece (romaine-life/ammon toolchain.pin), shortened.
const libclangText = `${pinText}
windows libclang-name clang+llvm-23.1.6-x86_64-pc-windows-msvc
windows libclang-archive clang+llvm-23.1.6-x86_64-pc-windows-msvc.tar.xz
windows libclang-url https://artifacts.home.romaine.life/general/github/llvm/llvm-project/releases/download/llvmorg-23.1.6/clang+llvm-23.1.6-x86_64-pc-windows-msvc.tar.xz
windows libclang-sha256 16af05919cf36958dfb4ddaa4fc4d9d4ff577f5daeb76bc112ea49cd8ced82b2
windows libclang-member bin/libclang.dll
windows libclang-member lib/clang/23/include
`;

test("the toolchain's libclang piece is read with its members, and refused when part of it is missing", () => {
  const win = toolchainPin(libclangText, 'win32');
  assert.equal(win.name, 'llvm-mingw-20261117-ucrt-x86_64');
  assert.deepEqual(win.libclang, {
    name: 'clang+llvm-23.1.6-x86_64-pc-windows-msvc',
    archive: 'clang+llvm-23.1.6-x86_64-pc-windows-msvc.tar.xz',
    url: 'https://artifacts.home.romaine.life/general/github/llvm/llvm-project/releases/download/llvmorg-23.1.6/clang+llvm-23.1.6-x86_64-pc-windows-msvc.tar.xz',
    sha256: '16af05919cf36958dfb4ddaa4fc4d9d4ff577f5daeb76bc112ea49cd8ced82b2',
    members: ['bin/libclang.dll', 'lib/clang/23/include'],
  });
  assert.equal(win['libclang-name'], undefined);
  assert.equal(toolchainPin(libclangText, 'linux').libclang, null);
  assert.throws(() => toolchainPin(libclangText.replace(/windows libclang-sha256 .*\n/, ''), 'win32'), /libclang has no libclang-sha256/);
  assert.throws(() => toolchainPin(libclangText.replace(/windows libclang-member .*\n/g, ''), 'win32'), /names no libclang-member/);
  assert.throws(() => toolchainPin(libclangText.replace('libclang-url https://artifacts.home.romaine.life/general/github/', 'libclang-url https://github.com/'), 'win32'), /Artifact Keeper/);
});

test('a piece of the toolchain is installed with only its members, once, and refused when the archive lacks one', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'c-piece-')), home = path.join(work, 'home'), src = path.join(work, 'src');
  try {
    const name = 'clang+llvm-test';
    for (const [file, text] of [['bin/libclang.dll', 'dll'], ['lib/clang/23/include/stddef.h', 'h'], ['bin/clang-tidy.exe', 'not wanted']]) {
      fs.mkdirSync(path.dirname(path.join(src, name, file)), {recursive: true});
      fs.writeFileSync(path.join(src, name, file), text);
    }
    const made = spawnSync(tar, ['-cf', path.join(work, 'piece.tar'), '-C', src, name], {encoding: 'utf8'});
    assert.equal(made.status, 0, made.stderr);
    const bytes = fs.readFileSync(path.join(work, 'piece.tar')), sha256 = createHash('sha256').update(bytes).digest('hex');
    let fetches = 0;
    const fetch = async () => { fetches++; return {ok: true, arrayBuffer: async () => bytes}; };
    const piece = {name, archive: 'piece.tar', url: 'https://artifacts.home.romaine.life/piece.tar', sha256, members: ['bin/libclang.dll', 'lib/clang/23/include']};
    const first = await installPiece(home, piece, {fetch}), dir = path.join(home, 'toolchain', name);
    assert.deepEqual(first, {dir, fetched: true});
    assert.equal(fs.readFileSync(path.join(dir, 'bin', 'libclang.dll'), 'utf8'), 'dll');
    assert.ok(fs.existsSync(path.join(dir, 'lib', 'clang', '23', 'include', 'stddef.h')));
    assert.ok(!fs.existsSync(path.join(dir, 'bin', 'clang-tidy.exe')));
    assert.equal(fs.readFileSync(path.join(dir, '.ammon-sha256'), 'utf8'), sha256);
    assert.deepEqual(await installPiece(home, piece, {fetch}), {dir, fetched: false});
    assert.equal(fetches, 1);
    // tar refuses a member the archive lacks, and nothing is left installed.
    await assert.rejects(installPiece(path.join(work, 'other'), {...piece, members: ['bin/libclang.so']}, {fetch}), /exited|holds no/);
    assert.deepEqual(fs.readdirSync(path.join(work, 'other', 'toolchain')), []);
  } finally { fs.rmSync(work, {recursive: true, force: true}); }
});

test("Ammon's report: a step a line and a summary; a line cut short is dropped", () => {
  const text = [
    '{"kind":"compile","label":"trial [unity]","ms":12.3,"hit":false,"exit":0}',
    '{"kind":"link","label":"trial.exe","ms":0.1,"hit":true,"exit":0}',
    '{"kind":"test","label":"trial/test/trial_test [address]","ms":401.0,"hit":false,"exit":1}',
    '{"summary":true,"ok":false,"steps":9,"hits":2,"ran":7,"failed":1,"ms":1234.4,"key_ms":3.4}',
    '{"kind":"compile","label":"cut',
  ].join('\n');
  assert.deepEqual(readReport(text), {
    steps: [{how: 'ran', ms: 12.3, step: 'compile', label: 'trial [unity]'}, {how: 'hit', ms: 0.1, step: 'link', label: 'trial.exe'},
      {how: 'FAIL', ms: 401, step: 'test', label: 'trial/test/trial_test [address]'}],
    components: [],
    cold: [],
    summary: {ok: false, steps: 9, hits: 2, ran: 7, failed: 1, ms: 1234, keyMs: 3.4}});
  assert.deepEqual(readReport(''), {steps: [], components: [], cold: [], summary: null});
});

test("Ammon's report over several components: a line a component, and the program's link inputs without the stamp", () => {
  const text = [
    '{"kind":"pull","label":"ix/tuner","ms":20.0,"hit":true,"exit":0}',
    '{"kind":"component","name":"tuner","key":"aa","uses":["platform"]}',
    '{"kind":"component","name":"platform","key":"bb"}',
    '{"summary":true,"ok":true,"steps":4,"hits":3,"ran":1,"failed":0,"ms":50.0,"key_ms":1.0,"program_inputs_key":"cc"}',
  ].join('\n');
  const read = readReport(text);
  assert.deepEqual(read.steps, [{how: 'hit', ms: 20, step: 'pull', label: 'ix/tuner'}]);
  assert.deepEqual(read.components, [{name: 'tuner', key: 'aa', uses: ['platform']}, {name: 'platform', key: 'bb', uses: []}]);
  assert.equal(read.summary.programInputsKey, 'cc');
});
test('LeakSanitizer is asked for on Linux and never on Windows, whose ASan refuses it', () => {
  assert.match(sanitizerEnv('linux').ASAN_OPTIONS, /detect_leaks=1/);
  assert.doesNotMatch(sanitizerEnv('win32').ASAN_OPTIONS, /detect_leaks/);
  for (const platform of ['linux', 'win32']) assert.match(sanitizerEnv(platform).UBSAN_OPTIONS, /halt_on_error=1/);
});

test("clang-tidy reads the repository's own sources from the compile commands, each once", () => {
  const root = path.resolve('/w/trial');
  const commands = [
    {directory: root, file: 'src/hello.c'}, {directory: root, file: path.join(root, 'src', 'hello.c')},
    {directory: root, file: 'test/hello_test.c'}, {directory: root, file: 'out/gen/trial/table/table.c'},
    {directory: root, file: path.resolve('/elsewhere/dep.c')},
  ];
  assert.deepEqual(ownSources(commands, root), ['src/hello.c', 'test/hello_test.c']);
});

test('a C component is tested on both platforms, with no topic to choose them', () => {
  const cfg = resolve({suites: ['c']}, [], 'ix/trial');
  assert.deepEqual(cfg.c.platforms, ['ubuntu-latest', 'windows-latest']);
  assert.deepEqual(checkVariants('c', cfg).map(v => v.key), ['c.test/ubuntu-latest', 'c.test/windows-latest']);
  assert.equal(nativeJob('c.test', 'ubuntu-latest'), 'check-test-linux');
  assert.equal(nativeJob('c.test', 'windows-latest'), 'check-test-windows');
});

// tuimail's live tests run against GreenMail (ORD-550): with a service- topic, a C component's
// Linux tests run in check-services, with the services started on the job's network and their
// addresses in the tests' environment, in check-test-linux's place, as the go and rust suites'.
test('a C component with a service- topic runs its Linux tests with the services, in check-test-linux\'s place', () => {
  const cfg = resolve({suites: ['c']}, ['service-greenmail'], 'ix/tuimail');
  assert.ok(cfg.service.greenmail);
  assert.deepEqual(checkVariants('c', cfg).map(v => v.key), ['c.test/windows-latest', 'c.test/services']);
  assert.equal(nativeJob('c.test', 'services'), 'check-services');
  assert.deepEqual(testJobs('c', cfg, () => true), {platforms: ['ubuntu-latest', 'windows-latest'], linux: false, windows: true, services: true});
  const workflow = YAML.parse(fs.readFileSync(path.join(suites, 'c', 'ci.yml'), 'utf8'));
  const job = workflow.jobs['check-services'], runs = job.steps.map(step => step.run).filter(Boolean);
  assert.equal(job['runs-on'], 'ubuntu-latest');
  assert.deepEqual(runs, ['node _ci/suites/services.mjs start', 'node _ci/suites/c/test.mjs', 'node _ci/suites/services.mjs stop']);
  assert.equal(job.steps.find(step => step.run === 'node _ci/suites/services.mjs stop').if, 'always()');
  assert.equal(workflow.jobs.scope.outputs['has-services'], '${{ steps.scope.outputs.has-services }}');
  assert.equal(workflow.jobs.scope.outputs['service-test'], '${{ steps.scope.outputs.service-test }}');
  assert.ok(workflow.jobs['reused-checks'].needs.includes('check-services'));
  // Its Ammon home is its own: a test run cached without the services never stands in for one with them.
  assert.equal(ammonHomeName({CI_SERVICE_NETWORK: 'ci-services-0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'}), 'ammon-services');
  assert.equal(ammonHomeName({}), 'ammon');
  // So is a job's with test tools, by each tool and its version (ORD-859).
  assert.equal(ammonHomeName({}, ['bash', 'hexdump']), `ammon-bash-${testToolDefs.bash.version}-hexdump`);
  assert.equal(ammonHomeName({CI_SERVICE_NETWORK: 'x'}, ['hexdump']), 'ammon-services-hexdump');
  // In sorted order, whatever order the topics gave, so a pull request's home is the batch's.
  assert.equal(ammonHomeName({}, ['hexdump', 'bash']), ammonHomeName({}, ['bash', 'hexdump']));
  // With an Ammon that takes --test-key, the tools are in the component's test runs' keys instead,
  // and the home is plain ammon (ORD-1072).
  assert.equal(toolsKey(['hexdump', 'bash']), `bash-${testToolDefs.bash.version}+hexdump`);
  assert.deepEqual(testKey('ix/shell', ['hexdump', 'bash']), ['--test-key', `ix/shell=bash-${testToolDefs.bash.version}+hexdump`]);
  assert.deepEqual(testKey('ix/tuner', []), []);
  // check-services shares the machine's home, so its runs are keyed apart (ORD-550, ORD-1144).
  assert.deepEqual(testKey('ix/tuner', [], true), ['--test-key', 'ix/tuner=services']);
  assert.deepEqual(testKey('ix/shell', ['bash'], true), ['--test-key', `ix/shell=bash-${testToolDefs.bash.version}+services`]);
  // Without one, nothing changes: both platforms' own jobs.
  assert.deepEqual(testJobs('c', resolve({suites: ['c']}, [], 'ix/trial'), () => true), {platforms: ['ubuntu-latest', 'windows-latest'], linux: true, windows: true, services: false});
});

test('a C program outside the world that runs on Linux alone is tested on Linux alone (c-test-linux)', () => {
  const cfg = resolve({suites: ['c']}, ['c-test-linux'], 'romaine-life/anvil');
  assert.deepEqual(cfg.c.platforms, ['ubuntu-latest']);
  assert.deepEqual(checkVariants('c', cfg).map(v => v.key), ['c.test/ubuntu-latest']);
});

test("a C component's tests read its sources, its tests and what they name, not its docs", () => {
  const files = ['src/hello.c', 'src/main.c', 'include/trial.h', 'test/hello_test.c', 'test/data/case.txt', 'gen/table.c', 'gen/table/input.txt', 'README.md', 'docs/x.md', 'notes.txt'];
  const read = file => file === 'test/hello_test.c' ? 'FILE *f = fopen("test/data/case.txt", "r");' : '';
  const {own, found} = buildInputs('c', {files, read});
  for (const file of ['src/hello.c', 'include/trial.h', 'test/hello_test.c', 'test/data/case.txt', 'gen/table/input.txt']) assert.ok(relevant([file], 'c.test', found, own), file);
  for (const file of ['README.md', 'docs/x.md', 'notes.txt']) assert.equal(relevant([file], 'c.test', found, own), false, file);
});

test("the job's cost report names its phases, each Ammon run's steps and the checks", () => {
  const t = 1_800_000_000_000;
  const records = [
    {kind: 'span', phase: 'fetch', label: 'toolchain', start: t, end: t + 2000},
    {kind: 'span', phase: 'build and test', label: 'tests', start: t + 2000, end: t + 7000},
    {kind: 'ammon', label: 'build, and tests under ASan and UBSan', start: t + 2000, end: t + 7000, status: 1,
      steps: [{how: 'ran', ms: 1500, step: 'compile', label: 'trial [unity]'}, {how: 'ran', ms: 300, step: 'link', label: 'trial.exe'}, {how: 'FAIL', ms: 900, step: 'test', label: 'trial/test/hello_test [address]'}],
      summary: {steps: 4, hits: 1, ran: 3, failed: 1, ms: 5000, keyMs: 2.5}},
    {kind: 'check', name: 'house checker', status: 'not run', note: 'none pinned yet (ORD-131)'},
  ];
  const report = costReport(records, {job: 'c win32', start: t, end: t + 8000});
  assert.deepEqual(report.phases, {fetch: 2, compile: 0, link: 0, 'test run': 0, other: 1, 'build and test': 5});
  assert.deepEqual(report.runs[0].byKind.compile, {steps: 1, ran: 1, hits: 0, failed: 0, ms: 1500});
  assert.deepEqual(report.runs[0].tests, [['trial/test/hello_test [address]', 900, 'FAIL']]);
  const lines = costLines(report).join('\n');
  assert.match(lines, /4 steps, 1 hits, 3 ran, 1 failed/);
  assert.match(lines, /hello_test \[address\] .*FAILED/);
  assert.match(lines, /house checker: not run; none pinned yet \(ORD-131\)/);
  // An Ammon before romaine-life/ammon#44 says nothing of the store.
  assert.equal(report.runs[0].store, undefined);
  assert.doesNotMatch(lines, /house store:|DEFECT/);
});

test("Ammon's report names each store hit's writer and the test programs linked whose runs then hit (ORD-1144)", () => {
  const text = [
    '{"kind":"compile","label":"trial [unity]","ms":1.0,"hit":true,"exit":0,"writer":"upstairspc ci-job-7"}',
    '{"kind":"compile","label":"trial/test/a_test.c","ms":1.0,"hit":true,"exit":0,"writer":"upstairspc ci-job-7"}',
    '{"kind":"compile","label":"trial/x.c","ms":1.0,"hit":true,"exit":0}',
    '{"kind":"link","label":"trial/test/a_test [address]","ms":90.0,"hit":false,"exit":0}',
    '{"kind":"test","label":"trial/test/a_test [address]","ms":0.2,"hit":true,"exit":0,"writer":"nelsonpc ci-job-9","relinked":true}',
    '{"summary":true,"ok":true,"steps":5,"hits":4,"ran":1,"failed":0,"ms":100.0,"key_ms":1.0,"store_hits":3,"store_elsewhere":2,"relinked":1}',
  ].join('\n');
  const read = readReport(text);
  assert.deepEqual(read.steps[0], {how: 'hit', ms: 1, step: 'compile', label: 'trial [unity]', writer: 'upstairspc ci-job-7'});
  assert.deepEqual(read.steps[2], {how: 'hit', ms: 1, step: 'compile', label: 'trial/x.c'});
  assert.deepEqual(read.steps[4], {how: 'hit', ms: 0.2, step: 'test', label: 'trial/test/a_test [address]', writer: 'nelsonpc ci-job-9', relinked: true});
  assert.equal(read.summary.storeHits, 3);
  assert.equal(read.summary.storeElsewhere, 2);
  assert.equal(read.summary.relinked, 1);
  const t = 1_800_000_000_000;
  const report = costReport([{kind: 'ammon', label: 'tests', start: t, end: t + 1000, status: 0, steps: read.steps, summary: read.summary}], {job: 'c win32', start: t, end: t + 1000});
  assert.deepEqual(report.runs[0].store, {hits: 3, elsewhere: 2, writers: [['upstairspc ci-job-7', 2], ['nelsonpc ci-job-9', 1]], relinked: ['trial/test/a_test [address]']});
  const lines = costLines(report).join('\n');
  assert.match(lines, /house store: 3 hits, 2 written on another machine; writers: upstairspc ci-job-7 \(2\), nelsonpc ci-job-9 \(1\)/);
  assert.match(lines, /DEFECT, 1 test program linked whose run then hit \(should be 0, ORD-1144\): trial\/test\/a_test \[address\]/);
  // None relinked: no flag.
  const clean = costReport([{kind: 'ammon', label: 'tests', start: t, end: t + 1000, status: 0, steps: read.steps.map(({relinked, ...step}) => step), summary: {...read.summary, relinked: 0}}], {job: 'c win32', start: t, end: t + 1000});
  assert.doesNotMatch(costLines(clean).join('\n'), /DEFECT/);
});
