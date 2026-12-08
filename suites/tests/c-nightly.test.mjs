import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {ammonTakes, analysisKey, bareArgs, refusalsByCause, cComponents, compareBuilds, definitionMap, filedSignatures, findingBody, fuzzStats, gccArgs, gccDiagnostics,
  invocationList, nightFindings, nightLines, openProjectToken, pack, pool, sanitizerReports, sarifFindings, signature, splitLabel, stepTimes, unpack} from '../c/nightly.mjs';
import {tools} from '../tools.mjs';

test("Ammon's usage says whether it takes the nightly's --lto and --fuzz", () => {
  const old = 'usage: ammon [<folder>] [--profile debug|release] [--sanitize address|thread|none] [--split unity|file]';
  assert.deepEqual(ammonTakes(old), {lto: false, fuzz: false});
  assert.deepEqual(ammonTakes(`${old} [--lto thin|none] [--fuzz]`), {lto: true, fuzz: true});
});

test('a hit keeps the time its step took when it last ran, and the two builds line up by label', () => {
  const times = {'test c/test/a_test [test-release]': 40};
  const everyday = stepTimes([
    {how: 'ran', ms: 1200.4, step: 'compile', label: 'c, unity of 3 files [release]'},
    {how: 'ran', ms: 300, step: 'link', label: 'c/test/a_test [test-release]'},
    {how: 'hit', ms: 0.2, step: 'test', label: 'c/test/a_test [test-release]'},
    {how: 'ran', ms: 90, step: 'test', label: 'c/test/b_test [test-release]'},
  ], times);
  assert.equal(everyday[2].ms, 40);
  assert.equal(times['test c/test/b_test [test-release]'], 90);
  assert.deepEqual(splitLabel('c/test/a_test [test-release-lto]'), {base: 'c/test/a_test', config: 'test-release-lto'});
  const sped = stepTimes([
    {how: 'ran', ms: 2000, step: 'compile', label: 'c, unity of 3 files [release-lto]'},
    {how: 'ran', ms: 30, step: 'test', label: 'c/test/a_test [test-release-lto]'},
    {how: 'FAIL', ms: 5, step: 'test', label: 'c/test/b_test [test-release-lto]'},
  ], times);
  const compared = compareBuilds(everyday, sped);
  assert.deepEqual(compared.build, {everyday: 1500, sped: 2000});
  assert.deepEqual(compared.tests.map(t => [t.name, t.everyday.ms, t.sped.ms, t.sped.ok]), [['c/test/a_test', 40, 30, true], ['c/test/b_test', 90, 5, false]]);
  assert.deepEqual(compared.divergent, ['c/test/b_test']);
});

test('sanitizer reports: where, in the code under test, and what, with addresses and counts taken out', () => {
  const log = [
    'running',
    'src/sha256.c:41:5: runtime error: null pointer passed as argument 2, which is declared to never be null',
    '    #0 0x55d1 in sha256_update /w/ammon/src/sha256.c:41:5',
    '=================================================================',
    '==4242==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x602000000011 at pc 0x1 bp 0x2 sp 0x3',
    'READ of size 1 at 0x602000000011 thread T0',
    '    #0 0x7f00 in __interceptor_memcpy /llvm/compiler-rt/lib/asan/asan_interceptors.cpp:22',
    '    #1 0x55d2 in depfile_parse /w/ammon/src/depfile.c:30:9',
    '==4243==ERROR: LeakSanitizer: detected memory leaks',
    'WARNING: ThreadSanitizer: data race (pid=77)',
  ].join('\n');
  const r = sanitizerReports(log);
  assert.equal(r.length, 4);
  assert.deepEqual([r[0].tool, r[0].where], ['UBSan', {file: 'src/sha256.c', line: 41, function: 'sha256_update'}]);
  assert.match(r[0].kind, /argument N, which is declared/);
  assert.deepEqual([r[1].tool, r[1].kind, r[1].where.function, r[1].where.line], ['AddressSanitizer', 'heap-buffer-overflow', 'depfile_parse', 30]);
  assert.deepEqual([r[2].tool, r[2].kind], ['LeakSanitizer', 'detected memory leaks']);
  assert.deepEqual([r[3].tool, r[3].kind], ['ThreadSanitizer', 'data race']);
  assert.deepEqual(sanitizerReports('all passed\n'), []);
});

const entry = {directory: '/w/ammon', file: '/w/ammon/src/plan.c', output: '/w/ammon/out/release/commands/ammon/plan.o',
  arguments: ['/tc/bin/clang', '-std=c23', '-Wall', '-Werror', '-pedantic-errors', '-g', '-gcodeview', '-O2', '-fsanitize=address,undefined', '-fno-sanitize-recover=all',
    '-iquote', '/w/ammon/src', '-I', '/w/ammon/include', '-c', '/w/ammon/src/plan.c', '-o', '/w/ammon/out/release/commands/ammon/plan.o']};

test("an entry's flags without its own output, for the analyzers; GCC without what is clang's", () => {
  assert.deepEqual(bareArgs(entry), ['-std=c23', '-Wall', '-Werror', '-pedantic-errors', '-g', '-gcodeview', '-O2', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-iquote', '/w/ammon/src', '-I', '/w/ammon/include']);
  // On Windows GCC would check formats as msvcrt's, which lacks %z; there it leaves formats out.
  assert.deepEqual(gccArgs(entry, '/t/0.s', 'win32').slice(9, 11), ['-Wno-format', '-fanalyzer']);
  const gcc = gccArgs(entry, '/t/0.s', 'linux');
  assert.deepEqual(gcc, ['-std=c23', '-Wall', '-pedantic-errors', '-g', '-O2', '-iquote', '/w/ammon/src', '-I', '/w/ammon/include', '-fanalyzer', '-fdiagnostics-color=never', '-S', path.resolve('/w/ammon', '/w/ammon/src/plan.c'), '-o', '/t/0.s']);
});

test("the cross-file map leaves out a definition two files make, and the invocation list parses each file", () => {
  const map = definitionMap(['9:c:@F@main /w/t/a_test.c\n17:c:@F@plan_build /w/src/plan.c\n', '9:c:@F@main /w/t/b_test.c\nnoise\n']);
  assert.equal(map, '17:c:@F@plan_build /w/src/plan.c\n');
  const list = invocationList([entry]);
  assert.match(list, /^".*plan\.c": \["\/tc\/bin\/clang", "-std=c23"/);
  assert.match(list, /"-I", "\/w\/ammon\/include", ".*plan\.c"\]\n$/);
  assert.doesNotMatch(list, /"-c"/);
});

test('SARIF results and GCC diagnostics, with paths under the checkout made relative', () => {
  const sarif = {runs: [{results: [{ruleId: 'core.NullDereference', message: {text: 'Dereference of null pointer'},
    locations: [{physicalLocation: {artifactLocation: {uri: 'file:///w/ammon/src/plan.c'}, region: {startLine: 12}}}]}]}]};
  assert.deepEqual(sarifFindings(sarif, '/w/ammon'), [{tool: 'clang analyzer', rule: 'core.NullDereference', message: 'Dereference of null pointer', file: 'src/plan.c', line: 12}]);
  const windows = {runs: [{results: [{ruleId: 'x', message: {text: 'm'}, locations: [{physicalLocation: {artifactLocation: {uri: 'file:///C:/w/ammon/src/os_win.c'}, region: {startLine: 3}}}]}]}]};
  assert.equal(sarifFindings(windows, 'C:\\w\\ammon')[0].file, 'src/os_win.c');
  // llvm-mingw's clang writes a Windows path as file://D:///...; it is the same file.
  windows.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri = 'file://D:///agents/ci/work/x/tmp/n/ammon/src/depfile.c';
  assert.equal(sarifFindings(windows, 'D:\\agents\\ci\\work\\x\\tmp\\n\\ammon')[0].file, 'src/depfile.c');
  const text = [
    "/w/ammon/src/plan.c:44:9: warning: use of NULL 'p' where non-null expected [CWE-476] [-Wanalyzer-null-argument]",
    '/w/ammon/src/os.h:3:1: error: expected identifier before numeric constant',
    'In function main:',
  ].join('\n');
  assert.deepEqual(gccDiagnostics(text, '/w/ammon'), [
    {severity: 'warning', option: '-Wanalyzer-null-argument', message: "use of NULL 'p' where non-null expected [CWE-476]", file: 'src/plan.c', line: 44},
    {severity: 'error', option: null, message: 'expected identifier before numeric constant', file: 'src/os.h', line: 3}]);
});

test("libFuzzer's final stats", () => {
  assert.deepEqual(fuzzStats('#2 INITED\nstat::number_of_executed_units: 81234\nstat::peak_rss_mb: 40\nDone'), {number_of_executed_units: 81234, peak_rss_mb: 40});
});

test('a platform job hands its result to the report job on one output line', () => {
  const value = {platform: 'linux', components: [{repository: 'romaine-life/ammon', text: 'x\ny'.repeat(500)}]};
  const packed = pack(value);
  assert.doesNotMatch(packed, /\n/);
  assert.deepEqual(unpack(packed), value);
  assert.equal(unpack(''), null);
});

test('pool runs at most n at once and keeps the order', async () => {
  let running = 0, most = 0;
  const out = await pool([5, 1, 3, 2], 2, async n => { running++; most = Math.max(most, running); await new Promise(r => setTimeout(r, n)); running--; return n * 2; });
  assert.deepEqual(out, [10, 2, 6, 4]);
  assert.equal(most, 2);
});

const night = platform => ({platform, started: 0, ended: 65000, ammon: 'Ammon romaine-life/ammon@594e09b8e9b2', gcc: 'gcc (xPack GCC x86_64) 15.2.0', failures: [], components: [{
  repository: 'romaine-life/ammon', commit: 'cb1aa4f00000000000000', phases: {fetch: 1000}, failures: [], skipped: [],
  everyday: {failed: []}, compare: {build: {everyday: 1000, sped: 1500}, tests: [{name: 'ammon/test/a_test', everyday: {ms: 100, ok: true}, sped: {ms: 80, ok: true}}], divergent: []},
  sanitized: {failed: []},
  findings: [{source: 'sped-up build under sanitizers', test: 'ammon/test/a_test', tool: 'UBSan', kind: 'null pointer passed as argument N',
    where: {file: 'src/sha256.c', line: platform === 'linux' ? 41 : 42, function: 'sha256_update'}, text: 'report'}],
  analyzer: {note: 'across translation units', files: 9, errors: [], findings: [{tool: 'clang analyzer', rule: 'core.NullDereference', message: 'Dereference of null pointer', file: 'src/plan.c', line: 12}]},
  gcc: {files: 9, refused: [], findings: []}}]});

test("a finding is one finding across platforms and nights: its signature leaves out the line", () => {
  const results = {linux: night('linux'), win32: night('win32')};
  const findings = nightFindings(results);
  assert.equal(findings.length, 2);
  assert.deepEqual(findings[0].platforms, ['Linux', 'Windows']);
  assert.equal(findings[0].sig, signature('romaine-life/ammon', results.win32.components[0].findings[0]));
  assert.match(findings[0].sig, /^[0-9a-f]{12}$/);
  const body = findingBody(findings[0]);
  assert.match(body, /romaine-life\/ammon at cb1aa4f/);
  assert.match(body, /\*\*Where:\*\* src\/sha256\.c:41 in sha256_update/);
  assert.match(body, /cause and the fix/);
  assert.match(findingBody(findings[1]), /false positive/);
});

test("the night's summary: each platform, each component's builds, tests, analyzers and the findings with their work packages", () => {
  const results = {linux: night('linux'), win32: null};
  const findings = nightFindings(results);
  const text = nightLines(results, {filed: new Map([[findings[0].sig, 'ORD-140']]), date: new Date('2026-12-08T11:00:00Z')}).join('\n');
  assert.match(text, /The C world's nightly, 2026-12-08/);
  assert.match(text, /### Linux \(1m 05s\)/);
  assert.match(text, /\*\*romaine-life\/ammon\*\* at cb1aa4f00000/);
  assert.match(text, /everyday .*, sped-up .* \+50%/);
  assert.match(text, /a_test .* → .* -20%/);
  assert.match(text, /clang analyzer \(across translation units\): 9 files, 1 findings/);
  assert.match(text, /ORD-140 romaine-life\/ammon: UBSan/);
  assert.match(text, /\[[0-9a-f]{12}\] romaine-life\/ammon: clang analyzer core\.NullDereference/);
  assert.match(nightLines({linux: {platform: 'linux', started: 0, ended: 1, failures: [], components: []}}).join('\n'), /No C component carries ci-c yet/);
});

test('findings already filed are known by the signature in their subject', () => {
  const filed = filedSignatures([{id: 9, displayId: 'ORD-140', subject: '[c-nightly 0123456789ab] UBSan: x'}, {id: 10, subject: 'a note'}]);
  assert.deepEqual([...filed], [['0123456789ab', 'ORD-140']]);
});

test('the C components are the repositories carrying ci-c, or the ones a dispatch names', async () => {
  assert.deepEqual(await cComponents({only: ' romaine-life/b, romaine-life/a '}), ['romaine-life/a', 'romaine-life/b']);
  const pages = [{data: [{full_name: 'romaine-life/ammon', topics: ['ci-c']}, {full_name: 'romaine-life/old', topics: ['ci-c'], archived: true}, {full_name: 'x/cmake', topics: ['ci-cmake']}]}];
  const urls = [];
  const fetch = async url => { urls.push(url); return {ok: true, json: async () => pages.shift() ?? {data: []}}; };
  assert.deepEqual(await cComponents({only: '', fetch}), ['romaine-life/ammon']);
  assert.match(urls[0], /repos\/search\?q=ci-c&topic=true/);
});

test("without its OpenBao role or client, the report stays in the log", async () => {
  const token = await openProjectToken({read: async () => { throw new Error('OpenBao sign-in as c-nightly: HTTP 400'); }});
  assert.equal(token, null);
  const asked = [];
  const got = await openProjectToken({read: async () => ({client_id: 'id', client_secret: 'secret'}),
    fetch: async (url, options) => { asked.push([url, options.body, options.headers.Authorization]); return {ok: true, json: async () => ({access_token: 'tok'})}; }});
  assert.equal(got, 'tok');
  assert.deepEqual(asked, [['https://openproject.home.romaine.life/oauth/token', 'grant_type=client_credentials&scope=api_v3', `Basic ${Buffer.from('id:secret').toString('base64')}`]]);
});

test('GCC 15 is pinned on both platforms through Artifact Keeper', () => {
  for (const platform of ['linux', 'win32']) {
    const [version, url, sha] = tools.gcc[platform];
    assert.equal(version, '15.2.0');
    assert.match(url, /^https:\/\/artifacts\.home\.romaine\.life\/general\/github\//);
    assert.match(sha, /^[0-9a-f]{64}$/);
  }
});

test("the analyzers' results are keyed on what they read: a new commit, Ammon, toolchain or GCC reruns them", () => {
  const parts = {commit: 'a', ammon: 'b', toolchain: 'LLVM-23.1.6-Linux-X64', gcc: 'gcc 15.2.0'};
  assert.equal(analysisKey(parts), analysisKey({...parts}));
  for (const field of Object.keys(parts)) assert.notEqual(analysisKey({...parts, [field]: 'changed'}), analysisKey(parts));
});

test("GCC leaves out clang's debug and coverage folders, and a driver's refusal is said once for every file it stops", () => {
  const e = {...entry, arguments: [...entry.arguments.slice(0, 3), '-fdebug-compilation-dir=.', '-fcoverage-compilation-dir=.', ...entry.arguments.slice(3)]};
  assert.ok(!gccArgs(e, '/t/0.s', 'linux').some(a => /compilation-dir/.test(a)));
  const refused = ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c'].map(file => ({file, errors: [{message: "GCC's driver: unrecognized command-line option '-fx'"}]}));
  refused.push({file: 'src/e.c', errors: [{message: 'initializer element is not constant'}]});
  assert.deepEqual([...refusalsByCause(refused)], [["GCC's driver: unrecognized command-line option '-fx'", ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c']], ['initializer element is not constant', ['src/e.c']]]);
});
