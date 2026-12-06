import test from 'node:test';
import assert from 'node:assert/strict';
import {inputs, relevant, matches, changed,pushFiles} from '../inputs.mjs';
import {broad} from '../input-patterns.mjs';
import {releaseInputs,releaseOwn} from '../release/inputs.mjs';
import {buildInputs} from '../build-inputs.mjs';
import {publishEvent} from '../lib.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {capture,run} from '../lib.mjs';

test('narrow checks read their tool\'s files; tests and a merge\'s release read all but docs, manifests and infrastructure', () => {
  for (const [job, patterns] of Object.entries(inputs)) {
    assert.ok(patterns.length, job);
    assert.equal(relevant(['unrelated/video.mp4'], job), broad.includes(job), job);
    if (!['docs.validate','rust.typos'].includes(job)) assert.equal(relevant(['docs/explanation.md'], job), false, job);
    assert.equal(relevant(['assets/embed.txt'], job, ['assets/embed.txt']), true, job);
  }
  assert.deepEqual([...broad].sort(), ['android.test','python.test','release.build','web-app.test']);
  const tests = ['cmd/app/main_test.go','internal/x/testdata/case.json','tests/cli.rs','crate/tests/it.rs','test/fixture.txt','benches/speed.rs','src/app.test.ts','frontend/src/view.spec.js','Tests/Unit/Parse.cs','App/Tests/Run.cs','app/src/test/kotlin/AppTest.kt','app/src/androidTest/kotlin/UiTest.kt','.gitignore','frontend/.gitignore','.forgejo/workflows/ci.yml'];
  for (const job of broad) {
    for (const file of ['frontend/src/app.ts','scripts/build.mjs','regress/case.sh','probes/probe.rs','.forgejo/container/run.cmd','Cargo.toml']) assert.ok(relevant([file], job), `${job} ${file}`);
    for (const file of ['README.md','frontend/README.md','docs/guide.txt','LICENSE','LICENSE-MIT','k8s/values.yaml','tofu/main.tf']) assert.equal(relevant([file], job), false, `${job} ${file}`);
    assert.ok(relevant(['README.md','src/main.rs'], job), job);
    // A file the repository names as an input (an archived README, a Go embed) counts even there.
    assert.ok(relevant(['README.md'], job, ['README.md']), job);
    // The tests read their own files and the workflows; a merge's release doesn't, since they can't change what it ships.
    for (const file of tests) assert.equal(relevant([file], job), job !== 'release.build', `${job} ${file}`);
  }
  assert.ok(relevant(['internal/x/testdata/embedded.txt'], 'release.build', ['internal/x/testdata/embedded.txt']));
  assert.ok(relevant(['src/app.test.ts','src/app.ts'], 'release.build'));
  // A workflow that builds a release part itself is an input to the release.
  const external = releaseInputs({release: {external: [{id: 'build', workflow: 'build.yml'}]}});
  assert.ok(relevant(['.forgejo/workflows/build.yml'], 'release.build', external));
  assert.equal(relevant(['.forgejo/workflows/checks.yml'], 'release.build', external), false);
});
test('a PowerShell release reads commands/ and its assets, so a tree write in at cuts none (AT-10)', () => {
  const own = releaseOwn({release: {toolchains: ['powershell']}});
  for (const file of ['commands/x.ps1','commands/lib/y.ps1','release/assets/powershell/z.txt']) assert.ok(relevant([file], 'release.build', [], own), file);
  for (const file of ['trees/a-menu.json','trees/a-bookmarks.json','tools/check.py']) assert.equal(relevant([file], 'release.build', [], own), false, file);
  // A toolchain with no rules for its inputs, a part built elsewhere, an image, a provider or a
  // module's source reads the whole repository as before.
  for (const release of [{toolchains: ['npm']}, {toolchains: ['python','go']}, {toolchains: ['powershell'], external: [{id: 'b', workflow: 'b.yml'}]}, {toolchains: ['powershell'], image: 'cluster'}, {toolchains: ['go'], tofuProvider: true}, {toolchains: ['go'], module: true}, {}]) assert.equal(releaseOwn({release}), undefined, JSON.stringify(release));
});
// A Rust, Go, .NET or CMake release reads what its build reads, its tests aside (PIPT-109).
test("a ruled toolchain's release reads its build's files, not its tests, docs or scripts", () => {
  const files = ['Cargo.toml', 'Cargo.lock', 'src/main.rs', 'tests/cli.rs', 'tests/fixtures/case.json', 'scripts/release.sh', 'notes.txt', 'at-app.json', 'go.mod', 'cmd/x/main.go', 'cmd/x/main_test.go'];
  const read = file => ({'Cargo.toml': '[package]\nname = "x"\n', 'tests/cli.rs': 'const CASE: &str = "tests/fixtures/case.json";\n'})[file] ?? '';
  const rust = releaseOwn({release: {toolchains: ['rust']}}, {files, read}), go = releaseOwn({release: {toolchains: ['go', 'powershell']}}, {files, read});
  for (const file of ['src/main.rs', 'Cargo.lock', 'release/assets/icon.ico']) assert.ok(relevant([file], 'release.build', [], rust), file);
  for (const file of ['tests/cli.rs', 'tests/fixtures/case.json', 'scripts/release.sh', 'notes.txt', 'at-app.json', 'README.md']) assert.equal(relevant([file], 'release.build', [], rust), false, file);
  for (const file of ['cmd/x/main.go', 'go.mod', 'commands/x.ps1']) assert.ok(relevant([file], 'release.build', [], go), file);
  assert.equal(relevant(['cmd/x/main_test.go'], 'release.build', [], go), false);
  // What a shipped source names counts, wherever it is; what only a test names doesn't.
  const named = releaseInputs({release: {toolchains: ['rust']}}, file => ({...{'Cargo.toml': '[package]\nname = "x"\n'}, 'src/main.rs': 'const HELP: &str = include_str!("../docs/help.txt");\n'})[file] ?? '', ['Cargo.toml', 'src/main.rs', 'docs/help.txt', 'tests/cli.rs', 'tests/fixtures/case.json']);
  assert.ok(relevant(['docs/help.txt'], 'release.build', named, rust));
  assert.equal(relevant(['tests/fixtures/case.json'], 'release.build', named, rust), false);
});
// What a toolchain's build reads comes from its rules and what the repository's files name
// (build-inputs.mjs, PIPT-109): Nelson 2026-12-05, a change to anything else runs no build or test.
test("a built check reads its toolchain's files and what the repository's sources name, nothing else", () => {
  const files = ['Cargo.toml', 'Cargo.lock', 'src/main.rs', 'src/lib.rs', 'crates/tool/Cargo.toml', 'crates/tool/build.rs', 'crates/tool/src/main.rs', 'crates/tool/proto/a.proto', 'crates/tool/notes.txt',
    'app/Cargo.toml', 'app/build.rs', 'app/src/main.rs', 'app/tauri.conf.json', 'probes/one.json', 'probes/two.json', 'docs/help.md', 'at-app.json', 'README.md', 'scripts/release.sh', '.forgejo/workflows/ci.yml', 'notes.txt'];
  const text = {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*", "app"]\n[package]\nname = "root"\n',
    'crates/tool/Cargo.toml': '[package]\nname = "tool"\n',
    // Every rerun-if-changed line a literal path: those paths, not the package.
    'crates/tool/build.rs': 'fn main() { println!("cargo:rerun-if-changed=proto/a.proto"); }\n',
    'app/Cargo.toml': '[package]\nname = "app"\n',
    // A build script whose reruns a library prints: the whole package, as Cargo would rerun it.
    'app/build.rs': 'fn main() { tauri_build::build() }\n',
    'src/lib.rs': 'pub const HELP: &str = include_str!("../docs/help.md");\n#[test] fn probes() { std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/probes")).unwrap(); }\nconst C: char = \'"\';\nconst S: &str = r#"at-app.json is "quoted""#;\n'
  };
  const options = {files, read: file => text[file] ?? ''};
  const {own, found} = buildInputs('rust', options);
  const reads = file => relevant([file], 'rust.test', found, own);
  for (const file of ['src/main.rs', 'Cargo.lock', 'crates/tool/Cargo.toml', 'crates/tool/proto/a.proto', 'app/tauri.conf.json', 'probes/one.json', 'docs/help.md']) assert.ok(reads(file), file);
  for (const file of ['crates/tool/notes.txt', 'README.md', 'at-app.json', 'scripts/release.sh', '.forgejo/workflows/ci.yml', 'notes.txt', 'unrelated/video.mp4']) assert.equal(reads(file), false, file);
  // A raw string names at-app.json only inside a longer string; quoted, it counts.
  assert.ok(relevant(['at-app.json'], 'rust.test', buildInputs('rust', {files, read: file => file === 'src/main.rs' ? 'const M: &str = "at-app.json";\n' : text[file] ?? ''}).found, own));
  // Go: its sources, module files and test data, its embeds and what a source names.
  const go = buildInputs('go', {files: ['go.mod', 'main.go', 'native.c', 'internal/x/x.go', 'internal/x/testdata/a.txt', 'web/index.html', 'fixtures/b.json', 'notes.txt', 'at-app.json'],
    read: file => ({'main.go': 'package main\n//go:embed web\nvar web embed.FS\n', 'internal/x/x.go': 'package x\nconst f = `../../fixtures/b.json`\n'})[file] ?? ''});
  for (const file of ['main.go', 'go.mod', 'native.c', 'internal/x/testdata/a.txt', 'web/index.html', 'fixtures/b.json']) assert.ok(relevant([file], 'go.test', go.found, go.own), file);
  for (const file of ['notes.txt', 'at-app.json']) assert.equal(relevant([file], 'go.test', go.found, go.own), false, file);
  // CMake: what its lists name, tmux's grammar and manual among them, and its C sources.
  const cmake = buildInputs('cmake', {files: ['CMakeLists.txt', 'cmd-parse.y', 'tmux.1', 'src/a.c', 'regress/case.sh', 'notes.txt'], read: file => file === 'CMakeLists.txt' ? 'add_custom_command(OUTPUT x.c DEPENDS cmd-parse.y)\ninstall(FILES tmux.1)\nadd_test(NAME r COMMAND ${CMAKE_CURRENT_SOURCE_DIR}/regress/case.sh)\n' : ''});
  for (const file of ['cmd-parse.y', 'tmux.1', 'src/a.c', 'regress/case.sh']) assert.ok(relevant([file], 'cmake.test', cmake.found, cmake.own), file);
  assert.equal(relevant(['notes.txt'], 'cmake.test', cmake.found, cmake.own), false);
  // .NET: a project's sources and what its project file includes, a test fixtures folder.
  const dotnet = buildInputs('dotnet', {files: ['App/App.csproj', 'App/Program.cs', 'Tests/Tests.csproj', 'Tests/Run.cs', 'Fixtures/a.json', 'Core/shared.txt', 'notes.txt'],
    read: file => ({'Tests/Tests.csproj': '<ItemGroup><None Include="..\\Fixtures\\**" CopyToOutputDirectory="Always" /></ItemGroup>', 'App/Program.cs': 'var x = File.ReadAllText("Core/shared.txt");'})[file] ?? ''});
  for (const file of ['App/Program.cs', 'Tests/Run.cs', 'Tests/Tests.csproj', 'Fixtures/a.json', 'Core/shared.txt']) assert.ok(relevant([file], 'dotnet.test', dotnet.found, dotnet.own), file);
  assert.equal(relevant(['notes.txt'], 'dotnet.test', dotnet.found, dotnet.own), false);
});
// at-update reads an app's manifest at the release's tag, so a change to it alone must cut a
// release: at (release-powershell, which reads only commands/) merged two with none. No build
// reads it, so that release builds nothing (release.mjs releaseScope, PIPT-109): the manifest is
// the manifest check's input and no release build's or test's.
test("an app's manifest is read by its check and no build", async () => {
  const {found, ownPatterns} = await import('../fingerprints.mjs');
  const read = () => null;
  for (const release of [{toolchains: ['powershell']}, {toolchains: ['go']}, {toolchains: ['rust']}, {toolchains: ['npm']}, {toolchains: ['dotnet']}, {toolchains: ['python']}, {toolchains: ['cmake']},
    {toolchains: ['powershell'], external: [{id: 'b', workflow: 'b.yml'}]}, {toolchains: ['go'], image: 'cluster'}, {module: true}, {}]) {
    const cfg = {release, cluster: {}};
    assert.equal(relevant(['at-app.json'], 'release.build', await found('release.build', cfg, read), releaseOwn(cfg)), false, JSON.stringify(release));
    assert.equal(relevant(['at-app.toml'], 'release.build', await found('release.build', cfg, read), releaseOwn(cfg)), false, JSON.stringify(release));
  }
  assert.ok(relevant(['at-app.json'], 'release.manifest'));
  assert.ok(relevant(['at-app.toml'], 'release.manifest'));
  for (const check of ['rust.test', 'go.test', 'dotnet.test', 'cmake.test', 'python.test', 'web-app.test', 'android.test']) assert.equal(relevant(['at-app.json'], check, await found(check, {}, read, []), ownPatterns(check, {}, read, [])), false, check);
  // An image's release (a web app's, a cluster service's) reads it too, beside what its Dockerfile copies.
  for (const job of ['web-app.image', 'cluster-service.image']) {
    assert.ok(relevant(['at-app.json'], job, await found(job, {}, read)), job);
    assert.ok(relevant(['at-app.toml'], job, await found(job, {}, read)), job);
    assert.equal(relevant(['src/at-app.json'], job, await found(job, {}, read)), false, job);
  }
  // Only the root's manifest, and nothing else of a PowerShell repository's tree.
  const powershell = {release: {toolchains: ['powershell']}};
  for (const file of ['trees/at-app.json', 'trees/a-menu.json']) assert.equal(relevant([file], 'release.build', await found('release.build', powershell, read), releaseOwn(powershell)), false, file);
});
test('the manifests check reads k8s/, where every render is', () => {
  for (const file of ['k8s/kustomization.yaml','k8s/values-unserved.yaml','k8s/templates/a.yaml']) assert.ok(relevant([file],'cluster-service.manifests'),file);
  assert.equal(relevant(['nas/other.ps1'],'cluster-service.manifests'),false);
});
test('globs include root files, nested files and deletions without a negative catch-all', () => {
  for (const file of ['main.go','cmd/app/main.go']) assert.ok(matches(file, '**/*.go'));
  assert.ok(matches('Cargo.toml', '**/Cargo.toml'));
  assert.ok(matches('k8s/values.yaml', 'k8s/**'));
  assert.equal(matches('k8s-other/values.yaml', 'k8s/**'), false);
  assert.equal(relevant(['old.go'], 'go.test'), true);
  assert.equal(relevant(['notes.txt'], 'go.test'), false);
  assert.equal(relevant(['tofu/main.tf'], 'go.test'), false);
  assert.equal(relevant(['README.md'], 'tofu.plan'), false);
});
test('missing bases fail instead of running everything', () => assert.throws(() => changed(''), /exact PR base/));
test('tofu push fallback applies only with no before or an all-zero before',()=>{
  assert.equal(pushFiles(''),null);assert.equal(pushFiles('0'.repeat(40)),null);
  assert.throws(()=>pushFiles('not-a-sha'),/invalid push/);
  assert.equal(relevant(['docs/guide.md'],'tofu.plan'),false);
  assert.equal(relevant(['tofu/main.tf'],'tofu.plan'),true);
});
test('push inputs include infrastructure reverted by a replacement head',()=>{
  const cwd=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'push-inputs-'));
  try {
    process.chdir(dir);run('git',['init','-b','main']);
    fs.mkdirSync('tofu');fs.writeFileSync('tofu/main.tf','base');
    const commit=()=>{run('git',['add','.']);run('git',['-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture']);return capture('git',['rev-parse','HEAD']);};
    const base=commit();fs.writeFileSync('tofu/main.tf','updated');const before=commit();
    run('git',['checkout','-b','replacement',base]);fs.writeFileSync('README.md','docs');const head=commit();
    assert.deepEqual(pushFiles(before,head).sort(),['README.md','tofu/main.tf']);
    assert.equal(relevant(pushFiles(before,head),'tofu.plan'),true);
    assert.throws(()=>pushFiles('f'.repeat(40),head),/git exited/);
  } finally {process.chdir(cwd);fs.rmSync(dir,{recursive:true,force:true});}
});
test('web tests read every package and directory, not only the ones a pattern named', () => {
  for (const file of ['frontend/src/app.ts','backend/server.js','other/package.json','src/unrelated.ts','scripts/check.mjs','drizzle/0001.sql']) assert.ok(relevant([file],'web-app.test'),file);
  assert.equal(relevant(['frontend/README.md'],'web-app.test'),false);
});
test('only a default branch push or dispatch publishes, including master', () => {
  assert.ok(publishEvent('push', 'refs/heads/master', 'master'));
  assert.ok(publishEvent('workflow_dispatch', 'refs/heads/main', 'main'));
  for (const event of ['pull_request','schedule','workflow_call']) assert.equal(publishEvent(event,'refs/heads/main','main'), false);
  assert.equal(publishEvent('push','refs/heads/feature','main'), false);
});
