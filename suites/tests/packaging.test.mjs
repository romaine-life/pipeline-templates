import test from 'node:test';
import assert from 'node:assert/strict';
import {packagingChanged} from '../release/inputs.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {capture,run,suites} from '../lib.mjs';
import {spawnSync} from 'node:child_process';
import {carriedTopics, currentEntry} from './repo-topics.mjs';

const cfg={version:1,web:{packages:['frontend']},release:{toolchains:['go','rust','npm','cmake','dotnet','python'],rustTargets:[{target:'x86_64-pc-windows-msvc'}]}};
test('packaging changes are the release inputs a source-only test would miss',()=>{
  for(const file of ['cmd/app/main.go','src/main.rs','src/native.cpp','App/Program.cs','src/tool.py','frontend/src/main.ts'])assert.equal(packagingChanged([file],cfg,()=>null),false,file);
  for(const file of ['cmd/app/app.manifest','resources/app.rc','resources/app.ico','vendor/gui.syso','installer/setup.wxs','ci/package/windows.ps1','scripts/build-release.mjs','Cargo.lock','go.sum','frontend/package-lock.json','uv.lock','App/packages.lock.json'])assert.equal(packagingChanged([file],cfg,()=>null),true,file);
  assert.equal(packagingChanged(['Cargo.lock'],{release:{toolchains:['go']}},()=>null),false);
  assert.equal(packagingChanged(['pinned-library.lock'],{release:{dependencies:[{lock:'pinned-library.lock'}]}},()=>null),true);
  // A change to what a release downloads (release/dependencies.json) rebuilds it on the PR.
  assert.equal(packagingChanged(['release/dependencies.json'],{release:{dependencies:[{url:'https://artifacts.home.romaine.life/x.7z',sha256:'a'.repeat(64),destination:'dist/x.dll'}]}},()=>null),true);
  assert.equal(packagingChanged(['unrelated/package-lock.json'],cfg,()=>null),false);
  for(const file of ['CMakeLists.txt','App/App.csproj','pyproject.toml'])assert.equal(packagingChanged([file],cfg,()=>null),true);
});
test('a PR builds its release whenever its merge would release, and not for docs alone (PIPT-70)',()=>{
  const cwd=process.cwd(),env={...process.env},dir=fs.mkdtempSync(path.join(os.tmpdir(),'packaging-scope-'));
  try {
    process.chdir(dir);carriedTopics(({version:1,release:{toolchains:['rust']}}));
    fs.writeFileSync('Cargo.toml','[package]\nname="app"\nversion="1.0.0"\n[features]\ndefault=[]\n');
    fs.mkdirSync('src');fs.writeFileSync('src/main.rs','fn main() {}');
    run('git',['init','-b','main']);
    const commit=()=>{run('git',['add','.']);run('git',['-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture']);};
    commit();const base=capture('git',['rev-parse','HEAD']);
    fs.writeFileSync('src/main.rs','fn main() { println!("source-only"); }');commit();
    // The CLI's own work takes about a second; the bound only stops a hung run, and a Windows
    // runner under a full queue took over 10 s to start it (ORD-42, 2026-12-05).
    const cli=()=>{
      const result=spawnSync(process.execPath,[path.join(suites,'inputs.mjs'),'release'],{cwd:dir,encoding:'utf8',timeout:120000,env:{...process.env,GITHUB_ACTIONS:'false',GITHUB_EVENT_NAME:'pull_request',BASE:base,GITHUB_OUTPUT:path.join(dir,'outputs')}});
      assert.equal(result.status,0,`release CLI exited ${result.status}: ${result.stderr || result.error}`);
      return fs.readFileSync('outputs','utf8');
    };
    let outputs=cli();
    assert.match(outputs,/^build=true$/m);assert.match(outputs,/^package=true$/m);
    // A docs-only PR builds nothing.
    const docs=capture('git',['rev-parse','HEAD']);
    // Only the README: the CLI's output file sits in the checkout too.
    fs.writeFileSync('README.md','# app\n');run('git',['add','README.md']);run('git',['-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-m','docs']);
    const docsOnly=spawnSync(process.execPath,[path.join(suites,'inputs.mjs'),'release'],{cwd:dir,encoding:'utf8',timeout:120000,env:{...process.env,GITHUB_ACTIONS:'false',GITHUB_EVENT_NAME:'pull_request',BASE:docs,GITHUB_OUTPUT:path.join(dir,'docs-outputs')}});
    assert.equal(docsOnly.status,0,docsOnly.stderr);
    assert.match(fs.readFileSync('docs-outputs','utf8'),/^package=false$/m);
    fs.appendFileSync('Cargo.toml','[profile.release]\nlto=true\n');commit();fs.writeFileSync('outputs','');
    outputs=cli();assert.match(outputs,/^package=true$/m);
  } finally {process.chdir(cwd);process.env=env;fs.rmSync(dir,{recursive:true,force:true});}
});
test('packaging compares only release configuration and Cargo feature/profile semantics',()=>{
  const cargo='[package]\nname="app"\nversion="1.0.0"\n[features]\ndefault=["tls"]\ntls=[]\n[profile.release]\nlto=true\n';
  const compare=after=>packagingChanged(['Cargo.toml'],cfg,()=>cargo,()=>after);
  assert.equal(compare(cargo+'\n[dependencies]\nserde="1"\n'),false);
  assert.equal(compare(cargo.replace('default=["tls"]','default=[]')),true);
  assert.equal(compare(cargo.replace('lto=true','lto=false')),true);
  assert.equal(compare('# formatting only\n'+cargo),false);
  assert.equal(packagingChanged(['Cargo.toml'],{release:{toolchains:['go']}},()=>cargo,()=>null),false);
  const npm=JSON.stringify({scripts:{build:'vite build',test:'vitest'}});
  assert.equal(packagingChanged(['frontend/package.json'],cfg,()=>npm,()=>npm.replace('vitest','vitest run')),false);
  assert.equal(packagingChanged(['frontend/package.json'],cfg,()=>npm,()=>npm.replace('vite build','vite build --minify')),true);
});
