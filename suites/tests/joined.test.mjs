import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {reserve,dispatchExternal,stagePart,finalize,materializeAsset,abandon} from '../release/protocol.mjs';
import {deployJoined} from '../release/deploy.mjs';
import {localBuilds,releasePlan} from '../release/plan.mjs';
import {imageBuild} from '../release.mjs';
import {completeExternal} from '../release/complete-external.mjs';
import {carriedTopics, currentEntry} from './repo-topics.mjs';
import {resolve} from '../topics.mjs';

test('joined release places Go and npm on Linux and only MSVC Rust on Windows',()=>{
  const result=releasePlan({release:{toolchains:['go','rust','npm'],rustTargets:[{target:'x86_64-unknown-linux-gnu'},{target:'x86_64-pc-windows-msvc'}]}},[{id:'app',buildmode:'',targets:[{goos:'linux',goarch:'amd64'}]}]);
  assert.deepEqual(result.matrix.include.map(p=>[p.toolchain,p.runner]),[['go','ubuntu-latest'],['rust','ubuntu-latest'],['rust','windows-latest'],['npm','ubuntu-latest']]);
  assert.throws(()=>releasePlan({release:{toolchains:['assets']}}),/declare the builders/);
});
test('a release goes to the PCs through at-update with the app topic, and home-sync installs none',()=>{
  const plan=topics=>releasePlan(resolve({suites:['release']},['release-npm',...topics]));
  assert.equal(plan([]).app,false);
  assert.equal(plan(['app']).app,true);
  // home-sync's old topic is no setting: it delivers nothing (AHT-231).
  assert.deepEqual(plan(['home-sync']),plan([]));
  // A Go library's release builds nothing and goes to no PC.
  assert.equal(releasePlan(resolve({suites:['release']},['release-module'])).app,false);
});
test('durable draft joins out-of-order callbacks, validates bytes and recovers without polling',async()=>{
  const cwd=process.cwd(),oldEnv={...process.env},oldFetch=globalThis.fetch;
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'joined-'));
  let rel=null,id=0,dispatches=0,callbacks=0,completionReceipt;const data=new Map(),states=[];
  try {
    process.chdir(root);fs.writeFileSync('.goreleaser.yaml','{version: 2, builds: [{id: app, main: ., targets: [linux_amd64_v1]}]}');
    Object.assign(process.env,{VERSION:'v0.1.1',SOURCE_SHA:'a'.repeat(40),GITHUB_SHA:'a'.repeat(40),GITHUB_EVENT_NAME:'push',GITHUB_REF:'refs/heads/main',DEFAULT_BRANCH:'main',GITHUB_SERVER_URL:'https://forgejo.romaine.life',GITHUB_REPOSITORY:'test/app',TOKEN:'test-token',DISPATCH_TOKEN:'test-token',GITHUB_OUTPUT:path.join(root,'outputs')});
    carriedTopics(({version:1,release:{toolchains:['go','rust','npm'],external:[{id:'build',workflow:'build.yml'}]}}));
    globalThis.fetch=async(url,options={})=>{
      const u=String(url),method=options.method || 'GET';let result={};
      if(u.includes('/attachments/')){assert.equal(options.headers.Authorization,'token download-token');assert.equal(rel.draft,false,'draft bytes must never use the web route');return new Response(data.get(Number(u.split('/').at(-1))));}
      assert.equal(options.headers.Authorization,'token test-token');
      if(u.endsWith('/repos/test/app/actions/workflows/build.yml/dispatches')){dispatches++;assert.equal(JSON.parse(options.body).inputs.part_id,'build');return new Response(null,{status:204});}
      if(u.endsWith('/actions/workflows/release%2Fci.yml/dispatches')){callbacks++;const body=JSON.parse(options.body);completionReceipt=JSON.parse(body.inputs.receipt);assert.equal(body.inputs['source-sha'],'a'.repeat(40));return new Response(null,{status:204});}
      if(u.endsWith('/api/v1/repos/test/app'))return Response.json({default_branch:'main'});
      if(u.endsWith('/releases/1') && method==='PATCH'){Object.assign(rel,JSON.parse(options.body));return Response.json(rel);}
      if(u.includes('/statuses/')){states.push(JSON.parse(options.body).state);return Response.json({});}
      if(u.endsWith('/releases/tags/v0.1.1'))return rel ? Response.json(rel) : new Response('{}',{status:404});
      if(u.endsWith('/releases') && method==='POST')rel={...JSON.parse(options.body),id:1,assets:[]};
      if(u.includes('/assets?')){
        const file=options.body.get('attachment'),bytes=Buffer.from(await file.arrayBuffer()),name=new URL(u).searchParams.get('name');
        const asset={id:++id,name,size:bytes.length,uuid:`uuid-${id}`,type:'attachment',browser_download_url:`https://forgejo.romaine.life/attachments/${id}`};
        data.set(id,bytes);rel.assets.push(asset);result=asset;
      }else if(method==='DELETE')rel.assets=rel.assets.filter(a=>a.id!==Number(u.split('/').at(-1)));
      else result=rel;
      return Response.json(result);
    };
    await reserve();await dispatchExternal();await reserve();await dispatchExternal();assert.equal(dispatches,1);assert.equal(rel.prerelease,true);
    assert.equal(await finalize(),false);
    fs.writeFileSync('macos.tar.gz','macOS binary');
    fs.mkdirSync('dist');fs.copyFileSync('macos.tar.gz','dist/macos.tar.gz');
    Object.assign(process.env,{RELEASE_SERVER_URL:'https://forgejo.romaine.life',RELEASE_REPOSITORY:'test/app',PART_ID:'build'});
    await completeExternal();assert.equal(callbacks,1);
    assert.equal(await finalize('build','success',completionReceipt),false);
    fs.writeFileSync('app.exe','signed Windows binary');fs.writeFileSync('web.tar.gz','npm assets');
    // The build named its own files; another part can't take one of them.
    await assert.rejects(stagePart('local',['app.exe','macos.tar.gz']),/another part uploaded: macos.tar.gz/);
    await stagePart('local',['app.exe','web.tar.gz']);assert.equal(await finalize(),true);assert.equal(rel.prerelease,false);
    rel.draft=false;assert.equal(await finalize('build','success',completionReceipt),true);rel.draft=true;
    assert.match(data.get(rel.assets.find(a=>a.name==='SHA256SUMS').id).toString(),/macos.tar.gz/);
    const binary=rel.assets.find(a=>a.name==='app.exe');binary.size++;
    await assert.rejects(finalize('build','success',completionReceipt),/differs from its receipt/);
    await stagePart('local',['app.exe','web.tar.gz']);assert.equal(await finalize('build','success',completionReceipt),true);
    process.env.SOURCE_SHA='b'.repeat(40);await assert.rejects(finalize('build'),/source SHA/);process.env.SOURCE_SHA='a'.repeat(40);
    await assert.rejects(finalize('unknown'),/undeclared/);
    await assert.rejects(finalize('build','failure'),/build failed/);assert.equal(states.at(-1),'failure');
    rel.draft=false;await assert.rejects(stagePart('build',['macos.tar.gz']),/published/);
    await assert.rejects(materializeAsset('app.exe','downloaded.exe'),/DOWNLOAD_TOKEN/);process.env.DOWNLOAD_TOKEN='download-token';
    await materializeAsset('app.exe','downloaded.exe');assert.equal(fs.readFileSync('downloaded.exe','utf8'),'signed Windows binary');
    // A release built only by the repository's build.yml publishes whatever files it uploaded.
    rel=null;data.clear();id=0;
    carriedTopics(({version:1,release:{toolchains:[],external:[{id:'build',workflow:'build.yml'}]}}));
    await reserve();await dispatchExternal();assert.equal(await finalize(),false);
    fs.writeFileSync('app.cer','certificate');
    completionReceipt=await stagePart('build',['macos.tar.gz','app.cer'],{deferReceipt:true});assert.equal(await finalize('build','success',completionReceipt),true);
    assert.deepEqual(rel.assets.map(a=>a.name).filter(n=>n!=='SHA256SUMS').sort(),['app.cer','macos.tar.gz']);
    await assert.rejects(stagePart('local',['app.exe']),/undeclared/);
    // With a joined image beside it, the release stages the image's image.txt as its own part,
    // and is complete once both are in (nelsong6/forgejo-runner's Linux and Windows runners).
    rel=null;data.clear();id=0;
    carriedTopics(({version:1,suites:['cluster-service'],release:{image:'cluster',external:[{id:'build',workflow:'build.yml'}]}}));
    await reserve();await dispatchExternal();assert.equal(await finalize(),false);
    fs.writeFileSync('image.txt',`forgejo.romaine.life/test/app:v0.1.1@sha256:${'b'.repeat(64)}`);
    await stagePart('local',['image.txt']);assert.equal(await finalize(),false,'the external part is still building');
    completionReceipt=await stagePart('build',['macos.tar.gz'],{deferReceipt:true});assert.equal(await finalize('build','success',completionReceipt),true);
    assert.deepEqual(rel.assets.map(a=>a.name).filter(n=>n!=='SHA256SUMS').sort(),['image.txt','macos.tar.gz']);
    carriedTopics(({version:1,release:{toolchains:[],external:[{id:'build',workflow:'build.yml'}]}}));
    // A part the merged PR's build.yml run already built isn't dispatched: finalize stages that
    // run's files itself and the release completes in the same run, with no callback.
    rel=null;data.clear();id=0;
    const before=dispatches;
    await reserve();await dispatchExternal(['build']);assert.equal(dispatches,before);
    await assert.rejects(stagePart('build',['macos.tar.gz']),/serialized Forgejo callback/);
    await stagePart('build',['macos.tar.gz','app.cer'],{reused:true});assert.equal(await finalize(),true);
    assert.deepEqual(rel.assets.map(a=>a.name).filter(n=>n!=='SHA256SUMS').sort(),['app.cer','macos.tar.gz']);
    await dispatchExternal();assert.equal(dispatches,before,'a part whose files are staged is never dispatched');
    carriedTopics(({version:1,release:{image:'web'},web:{image:true}}));
    const calls=[];
    await deployJoined(async(...args)=>calls.push(args),(...args)=>calls.push(args));
    assert.deepEqual(calls[0],['image.txt','.ci-image-pin']);assert.ok(calls[1][1][0].replaceAll('\\','/').endsWith('cluster-service/pin.mjs'));assert.equal(calls[1][1][1],'web');
  }finally{globalThis.fetch=oldFetch;process.chdir(cwd);for(const k of Object.keys(process.env))if(!(k in oldEnv))delete process.env[k];Object.assign(process.env,oldEnv);fs.rmSync(root,{recursive:true,force:true});}
});
test("a joined image beside an external part alone is the release's own part, which builds nothing of its own", async () => {
  const plan = releasePlan({release: {image: 'cluster', external: [{id: 'build', workflow: 'build.yml'}]}, cluster: {image: 'forgejo.romaine.life/o/runner'}});
  assert.equal(plan.local, true, 'its image.txt is a part the release stages itself');
  assert.equal(localBuilds(plan), false, 'no build or check-build job runs');
  assert.deepEqual(plan.external, [{id: 'build', workflow: 'build.yml'}]);
  // Without the image, an external part alone is still the whole release.
  const external = releasePlan({release: {external: [{id: 'build', workflow: 'build.yml'}]}});
  assert.equal(external.local, false);assert.equal(localBuilds(external), false);
  const builds = releasePlan({release: {toolchains: ['go'], image: 'cluster'}, cluster: {image: 'x'}}, [{id: 'app', buildmode: '', targets: [{goos: 'linux', goarch: 'amd64'}]}]);
  assert.equal(builds.local, true);assert.equal(localBuilds(builds), true);
});
test("the release suite's IMAGE_BUILD answers for each image, or for every image at once", () => {
  assert.equal(imageBuild('')('a'), true);
  assert.equal(imageBuild('false')('a'), false);
  assert.equal(imageBuild('true')('a'), true);
  const each = imageBuild(JSON.stringify({a: true, b: false}));
  assert.equal(each('a'), true);assert.equal(each('b'), false);assert.equal(each('c'), true);
});
test('a failed release run fails the release status it left pending, naming the run (PIPT-79)',async()=>{
  const oldEnv={...process.env},oldFetch=globalThis.fetch,posted=[];
  try {
    Object.assign(process.env,{SOURCE_SHA:'a'.repeat(40),GITHUB_SERVER_URL:'https://forgejo.romaine.life',GITHUB_REPOSITORY:'test/app',GITHUB_RUN_NUMBER:'6',TOKEN:'test-token'});
    globalThis.fetch=async(url,options={})=>{
      const u=String(url);
      if(u.endsWith(`/repos/test/app/commits/${'a'.repeat(40)}/status?limit=100`))return Response.json({state:'pending',statuses:[
        {context:'Release assets/v0.1.1',status:'pending'},{context:'Release assets/v0.1.0',status:'success'},{context:'Suite release / reserve (push)',status:'pending'}]});
      if(u.endsWith(`/repos/test/app/statuses/${'a'.repeat(40)}`) && options.method==='POST'){posted.push(JSON.parse(options.body));return Response.json({});}
      throw new Error(`unexpected ${options.method || 'GET'} ${u}`);
    };
    await abandon();
    assert.deepEqual(posted,[{state:'failure',context:'Release assets/v0.1.1',description:'Release run failed',target_url:'https://forgejo.romaine.life/test/app/actions/runs/6'}]);
  } finally {process.env=oldEnv;globalThis.fetch=oldFetch;}
});
