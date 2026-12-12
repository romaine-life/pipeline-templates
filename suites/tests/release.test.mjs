import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {stage, sourceRelease, publish, releaseScope, supersededBy, dispatch, syncMirrors} from '../release.mjs';
import {run, capture} from '../lib.mjs';
import {carriedTopics, currentEntry} from './repo-topics.mjs';

test('drafts recover interrupted uploads and published assets are immutable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'release-'));
  const asset = path.join(dir,'probe.exe');
  fs.writeFileSync(asset,'signed-binary');
  let release = null, calls = [], deny = false;
  const server = http.createServer(async (req,res) => {
    calls.push(`${req.method} ${req.url}`);
    assert.equal(req.headers.authorization,'token test-only');
    res.setHeader('Content-Type','application/json');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (deny) { res.writeHead(403).end('{}'); return; }
    if (req.method==='GET') { res.writeHead(release ? 200 : 404).end(JSON.stringify(release || {})); return; }
    if (req.url==='/releases' && req.method==='POST') release={...JSON.parse(body),id:1,assets:[]};
    if (req.method==='PATCH') release={...release,...JSON.parse(body)};
    if (req.method==='DELETE') release.assets=[];
    if (req.url.startsWith('/releases/1/assets?')) {
      assert.match(body,/signed-binary/);
      release.assets.push({id:2,name:'probe.exe',size:13});
    }
    res.writeHead(req.method==='DELETE' ? 204 : 200).end(JSON.stringify(release));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const args={url:`http://127.0.0.1:${server.address().port}`,tag:'v0.1.1',sha:'a'.repeat(40),files:[asset],token:'test-only'};
  try {
    await stage(args);
    assert.equal(release.draft,true);
    assert.equal(release.assets.length,1);
    calls=[];
    await stage(args);
    assert.ok(calls.includes('DELETE /releases/1/assets/2'));
    release.draft=false;
    calls=[];
    await stage(args);
    assert.deepEqual(calls,['GET /releases/tags/v0.1.1']);
    fs.writeFileSync(asset,'different');
    await assert.rejects(stage(args),/immutable/);
    release.draft=true;deny=true;
    await assert.rejects(stage(args),/HTTP 403/);
    await assert.rejects(stage({...args,files:[]}),/no assets/);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
test('source release, publication, pruning, dispatch and successful-input gating compose', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'release-lifecycle-'));
  const cwd=process.cwd(), originalFetch=globalThis.fetch, oldEnv={...process.env};
  let release=null,mirrors=[];const calls=[];
  try {
    process.chdir(dir);
    carriedTopics(({version:1,docs:{release:true}}),'test/source');
    // The repository's own released.yml runs once the release is out.
    fs.mkdirSync('.forgejo/workflows',{recursive:true});fs.writeFileSync('.forgejo/workflows/released.yml','on: workflow_dispatch\n');
    // A Go module's release dispatches nothing to its users: merge-queue writes their bumps (MQ-8).
    fs.writeFileSync('README.md','# Source\n');
    fs.writeFileSync('go.mod','module github.com/romaine-life/source\n');
    run('git',['init','-b','main']);run('git',['add','.']);
    run('git',['-c','user.name=test','-c','user.email=test@example.invalid','commit','-m','source']);
    const sha=capture('git',['rev-parse','HEAD']);run('git',['tag','v0.1.1']);
    Object.assign(process.env,{GITHUB_EVENT_NAME:'push',GITHUB_REF:'refs/heads/main',DEFAULT_BRANCH:'main',GITHUB_SERVER_URL:'https://forgejo.romaine.life',GITHUB_REPOSITORY:'test/source',GITHUB_SHA:sha,
      VERSION:'v0.1.1',TOKEN:'repo-token',DISPATCH_TOKEN:'dispatch-token',GITHUB_OUTPUT:path.join(dir,'outputs')});
    globalThis.fetch=async (url,options={}) => {
      const u=String(url),method=options.method || 'GET';calls.push([method,u]);
      assert.equal(options.headers.Authorization,u.includes('/push_mirrors') || u.endsWith('/test/source') || u.includes('/test/source/actions/') ? 'token dispatch-token' : 'token repo-token');
      let body={};
      if (u.endsWith('/releases/tags/v0.1.1') && !release) return new Response('{}',{status:404});
      if (u.endsWith('/releases') && method==='POST') release={...JSON.parse(options.body),id:1,assets:[]};
      if (u.includes('/assets?')) release.assets=[{id:2,name:'source.zip',size:1}];
      if (u.endsWith('/releases/1') && method==='PATCH') release={...release,...JSON.parse(options.body)};
      if (u.includes('/releases?')) body=[release];
      else if (u.includes('/releases')) body=release;
      else if (u.endsWith('/push_mirrors')) body=mirrors;
      else if (u.endsWith('/test/source')) body={default_branch:'master'};
      else if (u.endsWith('/dispatches')) {
        assert.deepEqual(JSON.parse(options.body),{ref:'master'});
        return new Response(null,{status:204});
      }
      return new Response(JSON.stringify(body),{status:200,headers:{'Content-Type':'application/json','x-total-count':'1'}});
    };
    await sourceRelease();assert.equal(release.draft,true);
    assert.ok(fs.statSync('dist/source.zip').size>0);
    await publish();assert.equal(release.draft,false);
    assert.ok(calls.some(([method,url])=>method==='GET' && url.endsWith('/test/source/push_mirrors')) && !calls.some(([,url])=>url.endsWith('/push_mirrors-sync')),'a repository without push mirrors syncs none');
    assert.equal(calls.some(([,url])=>url.includes('/repos/search') || url.includes('go%2Fdependencies.yml')),false,'a module release looks for no users and starts no take-up');
    assert.equal(calls.filter(([method,url])=>method==='POST' && url.endsWith('/test/source/actions/workflows/released.yml/dispatches')).length,1);
    // A repository with push mirrors syncs them first, so the GitHub copy the home Go proxy
    // reads has the tag as early as it can (PIPT-61).
    mirrors=[{remote_name:'github'}];calls.length=0;
    await dispatch();
    const synced=calls.findIndex(([method,url])=>method==='POST' && url.endsWith('/test/source/push_mirrors-sync'));
    const released=calls.findIndex(([method,url])=>method==='POST' && url.endsWith('/test/source/actions/workflows/released.yml/dispatches'));
    assert.ok(synced>=0 && released>synced,'the mirrors sync before anything else the release starts');
    await releaseScope('docs');assert.match(fs.readFileSync('outputs','utf8'),/build=false/);
    // A rerun on an image release's own commit delivers it (AVATARS-6).
    fs.writeFileSync('outputs','');await releaseScope('cluster-service');assert.equal(fs.readFileSync('outputs','utf8'),'build=true\n');
    // Started by hand, the same unchanged head releases (PIPT-37).
    process.env.GITHUB_EVENT_NAME='workflow_dispatch';fs.writeFileSync('outputs','');
    await releaseScope('docs');assert.equal(fs.readFileSync('outputs','utf8'),'build=true\n');
    process.env.GITHUB_EVENT_NAME='push';fs.writeFileSync('outputs','');
    await releaseScope('docs');assert.equal(fs.readFileSync('outputs','utf8'),'build=false\n');
    fs.writeFileSync('README.md','# Changed source\n');run('git',['add','README.md']);
    run('git',['-c','user.name=test','-c','user.email=test@example.invalid','commit','-m','change']);
    await releaseScope('docs');assert.match(fs.readFileSync('outputs','utf8'),/build=true/);
  } finally {
    globalThis.fetch=originalFetch;process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env,oldEnv);fs.rmSync(dir,{recursive:true,force:true});
  }
});
test("a mirror sync that loses the tag to Forgejo's own push is tried again, and a mirror that keeps failing fails the release (AVATARS-6)", async () => {
  const originalFetch=globalThis.fetch;let failures=0,syncs=0;const waits=[];
  globalThis.fetch=async (url,options={}) => {
    if (String(url).endsWith('/push_mirrors')) return Response.json([{remote_name:'github'}]);
    syncs++;
    return failures-->0 ? Response.json({message:'error occurred when syncing push mirror github'},{status:500}) : new Response(null,{status:200});
  };
  const sync=()=>syncMirrors({token:'t',url:'https://forgejo.test/api/v1/repos/o/r',wait:async ms=>{waits.push(ms);},log:()=>{}});
  try {
    failures=1;await sync();
    assert.equal(syncs,2);assert.deepEqual(waits,[10000]);
    syncs=0;failures=99;
    await assert.rejects(sync(),/failed to sync 3 times: .*HTTP 500/);
    assert.equal(syncs,3);
  } finally { globalThis.fetch=originalFetch; }
});
// site-login's merge of a doc comment and its README published a release and delivered it to
// every home PC (SES-359): a merge whose sources changed only in their comments releases nothing.
test("a merge that changed only comments since the release cuts none", async () => {
  const cwd=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'release-comments-')),oldEnv={...process.env},originalFetch=globalThis.fetch;
  try {
    process.chdir(dir);
    carriedTopics(({version:1,release:{toolchains:['rust']}}),'test/comments');
    const commit=()=>{run('git',['add','-A']);run('git',['-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','x']);};
    fs.mkdirSync('src');fs.writeFileSync('src/main.rs','/// How it ended.\nfn main() {}\n');fs.writeFileSync('README.md','# One\n');
    run('git',['init','-q','-b','main']);commit();run('git',['tag','v0.1.0']);
    Object.assign(process.env,{GITHUB_EVENT_NAME:'push',GITHUB_SERVER_URL:'https://forgejo.romaine.life',GITHUB_REPOSITORY:'test/comments',TOKEN:'t',GITHUB_OUTPUT:path.join(dir,'outputs')});
    globalThis.fetch=async url=>String(url).endsWith('/releases/latest') ? Response.json({tag_name:'v0.1.0'}) : new Response('{}',{status:404});
    const build=async()=>{fs.writeFileSync('outputs','');await releaseScope('release');return /build=true/.test(fs.readFileSync('outputs','utf8'));};
    fs.writeFileSync('src/main.rs','/// How it ended. Nothing calls it today:\n/// it is kept for later.\nfn main() {} // entry\n');fs.writeFileSync('README.md','# Two\n');commit();
    assert.equal(await build(),false);
    fs.writeFileSync('src/main.rs','/// How it ended. Nothing calls it today:\n/// it is kept for later.\nfn main() { println!(); }\n');commit();
    assert.equal(await build(),true);
  } finally {
    globalThis.fetch=originalFetch;process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env,oldEnv);fs.rmSync(dir,{recursive:true,force:true});
  }
});
// A merge that changed only the app's manifest since the release builds nothing: it publishes that
// release's files again under the new tag (release/carry.mjs, PIPT-109). Nelson, 2026-12-05.
test("a merge that changed only the manifest since the release carries its files", async () => {
  const cwd=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'release-manifest-')),oldEnv={...process.env},originalFetch=globalThis.fetch;
  try {
    process.chdir(dir);
    carriedTopics(({version:1,release:{toolchains:['rust']}}),'test/manifest');
    const commit=()=>{run('git',['add','-A']);run('git',['-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','x']);};
    fs.mkdirSync('src');fs.writeFileSync('Cargo.toml','[package]\nname = "x"\n');fs.writeFileSync('src/main.rs','fn main() {}\n');fs.writeFileSync('at-app.json','{"apps":{}}\n');
    run('git',['init','-q','-b','main']);commit();run('git',['tag','v0.1.0']);
    Object.assign(process.env,{GITHUB_EVENT_NAME:'push',GITHUB_SERVER_URL:'https://forgejo.romaine.life',GITHUB_REPOSITORY:'test/manifest',TOKEN:'t',GITHUB_OUTPUT:path.join(dir,'outputs')});
    globalThis.fetch=async url=>String(url).endsWith('/releases/latest') ? Response.json({tag_name:'v0.1.0'}) : new Response('{}',{status:404});
    const scope=async()=>{fs.writeFileSync('outputs','');await releaseScope('release');return fs.readFileSync('outputs','utf8');};
    fs.writeFileSync('at-app.json','{"apps":{"x":{}}}\n');fs.writeFileSync('README.md','# x\n');commit();
    assert.equal(await scope(),'build=true\nassets-from=v0.1.0\n');
    // With a source changed too, it builds.
    fs.writeFileSync('src/main.rs','fn main() { println!(); }\n');commit();
    assert.equal(await scope(),'build=true\nassets-from=\n');
    // A module's release is its source, which holds the manifest: it releases as before.
    carriedTopics(({version:1,release:{module:true}}),'test/manifest');run('git',['tag','v0.1.1']);
    globalThis.fetch=async url=>String(url).endsWith('/releases/latest') ? Response.json({tag_name:'v0.1.1'}) : new Response('{}',{status:404});
    fs.writeFileSync('at-app.json','{"apps":{"y":{}}}\n');commit();
    assert.equal(await scope(),'build=true\nassets-from=\n');
  } finally {
    globalThis.fetch=originalFetch;process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env,oldEnv);fs.rmSync(dir,{recursive:true,force:true});
  }
});
// A push run that came up late on a commit older than the newest release builds nothing: anvil's
// run 970 on f1446ba, the parent of v0.1.74's cc7afee, built and released v0.1.75 (PIPT-151,
// kb release-forward-only-nothing-twice).
test("a push run the default branch has moved past builds nothing once the branch's head has a run", async () => {
  const cwd=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'release-behind-')),oldEnv={...process.env},originalFetch=globalThis.fetch;
  try {
    process.chdir(dir);
    carriedTopics(({version:1,release:{toolchains:['rust']}}),'test/behind');
    const commit=()=>{run('git',['add','-A']);run('git',['-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','x']);};
    const sha=()=>run('git',['rev-parse','HEAD'],{stdio:['ignore','pipe','inherit'],encoding:'utf8'}).trim();
    fs.mkdirSync('src');fs.writeFileSync('Cargo.toml','[package]\nname = "x"\n');fs.writeFileSync('src/main.rs','fn main() {}\n');
    run('git',['init','-q','-b','main']);commit();run('git',['tag','v0.1.0']);
    fs.writeFileSync('src/main.rs','fn main() { println!(); }\n');commit();const behind=sha();
    fs.writeFileSync('src/main.rs','fn main() { println!("tip"); }\n');commit();const tip=sha();
    Object.assign(process.env,{GITHUB_EVENT_NAME:'push',DEFAULT_BRANCH:'main',GITHUB_SERVER_URL:'https://forgejo.romaine.life',GITHUB_REPOSITORY:'test/behind',TOKEN:'t',GITHUB_OUTPUT:path.join(dir,'outputs')});
    let runs=[],asked=[];
    globalThis.fetch=async url=>{
      const route=new URL(String(url)).pathname.replace('/api/v1/repos/test/behind','')+new URL(String(url)).search;asked.push(route);
      if (route==='/releases/latest') return Response.json({tag_name:'v0.1.0'});
      if (route==='/branches/main') return Response.json({commit:{id:tip}});
      if (route.startsWith('/compare/')) return Response.json({total_commits:route.startsWith(`/compare/${tip}...${behind}?`) ? 0 : 1});
      if (route.startsWith('/actions/runs?')) {
        const query=new URL(String(url)).searchParams;
        assert.equal(query.get('event'),'push');assert.equal(query.get('head_sha'),tip);
        return Response.json({workflow_runs:runs.filter(found=>found.workflow_id===query.get('workflow_id')),total_count:runs.length});
      }
      return new Response('{}',{status:404});
    };
    const scope=async suite=>{fs.writeFileSync('outputs','');asked=[];await releaseScope(suite);return fs.readFileSync('outputs','utf8');};
    run('git',['checkout','-q',behind]);
    // The head's run is waiting behind this one: it releases this commit's change with its own.
    runs=[{id:9,workflow_id:'release/ci.yml',commit_sha:tip,status:'waiting'}];
    assert.equal(await scope('release'),'build=false\n');
    // Another suite's run of the head is not this suite's release.
    assert.deepEqual((await supersededBy('release',behind)).run.id,9);
    assert.equal(await supersededBy('cluster-service',behind),null);
    // A cancelled or skipped run of the head releases nothing, and no run at all (a pin merge's
    // head) neither: this run builds.
    for (const status of ['cancelled','skipped']) {
      runs=[{id:9,workflow_id:'release/ci.yml',commit_sha:tip,status}];
      assert.match(await scope('release'),/build=true/);
    }
    runs=[];
    assert.match(await scope('release'),/build=true/);
    // The head's own run asks nothing about runs: it is the head.
    run('git',['checkout','-q','main']);runs=[{id:9,workflow_id:'release/ci.yml',commit_sha:tip,status:'running'}];
    assert.match(await scope('release'),/build=true/);
    assert.equal(asked.some(route=>route.startsWith('/compare/')||route.startsWith('/actions/runs')),false);
    // A commit off the default branch is not behind it.
    run('git',['checkout','-q','-b','side',behind]);fs.writeFileSync('src/main.rs','fn main() { println!("side"); }\n');commit();
    assert.match(await scope('release'),/build=true/);
    // A pull request's run never stands down for the branch.
    run('git',['checkout','-q',behind]);process.env.GITHUB_EVENT_NAME='pull_request';
    await scope('release');
    assert.equal(asked.includes('/branches/main'),false);
  } finally {
    globalThis.fetch=originalFetch;process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env,oldEnv);fs.rmSync(dir,{recursive:true,force:true});
  }
});
test("a late push run of a commit older than the newest release builds nothing", async () => {
  const cwd=process.cwd(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'release-older-')),oldEnv={...process.env},originalFetch=globalThis.fetch;
  try {
    process.chdir(dir);
    carriedTopics(({version:1,release:{toolchains:['rust']}}),'test/older');
    const commit=()=>{run('git',['add','-A']);run('git',['-c','user.name=test','-c','user.email=test@example.invalid','commit','-qm','x']);};
    fs.mkdirSync('src');fs.writeFileSync('Cargo.toml','[package]\nname = "x"\n');fs.writeFileSync('src/main.rs','fn main() {}\n');
    run('git',['init','-q','-b','main']);commit();run('git',['tag','v0.1.0']);
    fs.writeFileSync('src/main.rs','fn main() { println!(); }\n');commit();const older=run('git',['rev-parse','HEAD'],{stdio:['ignore','pipe','inherit'],encoding:'utf8'}).trim();
    fs.writeFileSync('src/main.rs','fn main() { println!("newer"); }\n');commit();run('git',['tag','v0.1.1']);
    Object.assign(process.env,{GITHUB_EVENT_NAME:'push',GITHUB_SERVER_URL:'https://forgejo.romaine.life',GITHUB_REPOSITORY:'test/older',TOKEN:'t',GITHUB_OUTPUT:path.join(dir,'outputs')});
    globalThis.fetch=async url=>String(url).endsWith('/releases/latest') ? Response.json({tag_name:'v0.1.1'}) : new Response('{}',{status:404});
    const scope=async suite=>{fs.writeFileSync('outputs','');await releaseScope(suite);return fs.readFileSync('outputs','utf8');};
    run('git',['checkout','-q',older]);
    assert.equal(await scope('release'),'build=false\n');
    assert.equal(await scope('cluster-service'),'build=false\n');
    // The newest release's own commit is not older: a rerun there still delivers it (AVATARS-6).
    run('git',['checkout','-q','v0.1.1']);
    assert.equal(await scope('cluster-service'),'build=true\n');
    // A descendant of the newest release builds as before.
    run('git',['checkout','-q','main']);fs.writeFileSync('src/main.rs','fn main() { println!("newest"); }\n');commit();
    assert.match(await scope('release'),/build=true/);
  } finally {
    globalThis.fetch=originalFetch;process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env,oldEnv);fs.rmSync(dir,{recursive:true,force:true});
  }
});
