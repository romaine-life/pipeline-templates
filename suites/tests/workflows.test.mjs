import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {suites} from '../lib.mjs';
import {nativeJob,workflowJobName} from '../fingerprints.mjs';
// A PR check job reads the plan of a run anvil started, or a native run's scope job (MQ-12 expand).
const either=name=>`\${{ github.event.plan.outputs.${name} || needs.scope.outputs.${name} }}`;
const suiteRef='${{ github.event.plan.suites_sha || needs.scope.outputs.suite-sha }}';
const hasLocal="(github.event.plan.outputs.has-local == 'true' || needs.scope.outputs.has-local == 'true')";
test('host jobs never request services, and history is limited to diff consumers',()=>{
  for(const suite of fs.readdirSync(suites,{withFileTypes:true}).filter(d=>d.isDirectory() && !['tests','node_modules'].includes(d.name))){
    for(const file of fs.readdirSync(path.join(suites,suite.name)).filter(f=>f.endsWith('.yml'))){
      const workflow=YAML.parse(fs.readFileSync(path.join(suites,suite.name,file),'utf8'));
      for(const [name,job]of Object.entries(workflow.jobs)){
        assert.equal(job.services,undefined,`${suite.name}/${name}: runner services are forbidden`);
        if(job.steps?.some(step=>step.run==='node _ci/suites/services.mjs start'))assert.ok(job.steps.some(step=>step.run==='node _ci/suites/services.mjs stop' && step.if==='always()'),`${suite.name}/${name}: cleanup after cancellation`);
        for(const step of job.steps || []){
          if(step.with?.['fetch-depth']===0)assert.ok(name==='scope',`${suite.name}/${name}: unnecessary history`);
          // A web app's tests get history only when its entry says they compare with the base.
          if(typeof step.with?.['fetch-depth']==='string')assert.equal(`${suite.name}/${name}:${step.with['fetch-depth']}`,"web-app/check-test:${{ (github.event.plan.outputs.test-history == 'true' || needs.scope.outputs.test-history == 'true') && '0' || '1' }}");
        }
      }
    }
  }
});

test('platform checks are fixed jobs with independent conditions and complete collector dependencies',()=>{
  for(const suite of ['go','rust','c','cmake','dotnet','python']) {
    const workflow=YAML.parse(fs.readFileSync(path.join(suites,suite,'ci.yml'),'utf8'));
    assert.equal(workflow.jobs['check-test'],undefined);
    for(const [platform,runner] of [['linux','ubuntu-latest'],['windows','windows-latest']]) {
      const name=`check-test-${platform}`,job=workflow.jobs[name];
      // The rust suite's Windows tests ask for the world's runner when the repository is a world root (PIPT-123).
      assert.equal(job['runs-on'],suite==='rust'&&platform==='windows'?"${{ github.event.plan.outputs.windows-runner || needs.scope.outputs.windows-runner || 'windows-latest' }}":runner);assert.equal(job.strategy,undefined);assert.equal(job.env,undefined);
      assert.equal(job.if,`github.event_name == 'pull_request' && !cancelled() && (github.event.plan || needs.scope.result == 'success') && (github.event.plan.outputs.test-${platform} == 'true' || needs.scope.outputs.test-${platform} == 'true')`);
      assert.equal(workflow.jobs.scope.outputs[`test-${platform}`],`\${{ steps.scope.outputs.test-${platform} }}`);
      assert.ok(workflow.jobs['reused-checks'].needs.includes(name));
    }
  }
  const release=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8'));
  assert.equal(release.jobs.build.strategy.matrix,'${{ fromJSON(needs.scope.outputs.matrix) }}');
  assert.equal(release.jobs['check-build'].strategy.matrix,'${{ fromJSON(github.event.plan.outputs.matrix || needs.scope.outputs.matrix) }}');
  assert.match(release.jobs.finalize.if,/always\(\)/);assert.match(release.jobs['reused-checks'].if,/always\(\)/);
});

test('PR packaging signs and verifies assembled assets with the merge signer, without publication',()=>{
  const workflow=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8'));
  const job=workflow.jobs['check-package'],steps=job.steps;
  assert.match(job.if,/github.event_name == 'pull_request'/);
  const assemble=steps.findIndex(step=>step.run==='node _ci/suites/release/assemble.mjs');
  const sign=steps.findIndex(step=>step.run==='node _ci/suites/release/sign-linux.mjs');
  const smoke=steps.findIndex(step=>step.run==='node _ci/suites/release/image.mjs check');
  assert.ok(assemble>=0 && assemble<sign && sign<smoke);
  const merge=workflow.jobs.finalize.steps.find(step=>step.run==='node _ci/suites/release/sign-linux.mjs');
  // Both read the certificate from OpenBao with the job's own identity, never an Actions secret.
  for(const [name,j] of [['check-package',job],['finalize',workflow.jobs.finalize]])assert.equal(j['enable-openid-connect'],true,name);
  for(const step of [steps[sign],merge])assert.equal(Object.values(step.env || {}).some(v=>/secrets\./.test(String(v))),false);
  assert.equal(steps[sign].env.VERSION,either('check-version'));
  assert.equal(workflow.jobs['check-build'].steps.find(step=>step.run==='node _ci/suites/release/build.mjs').env.VERSION,steps[sign].env.VERSION);
  assert.equal(steps.some(step=>/\bpublish\b|protocol\.mjs/.test(step.run || '')),false);
  assert.equal(steps[sign].env.TOKEN,undefined);
});

// A published archive's signature names its release tag, which home-sync checks; the
// publishing signer once ran with none and every archive it signed was refused (PIPT-37).
test('the publishing signer signs with the reserved release tag',()=>{
  const workflow=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8'));
  const sign=workflow.jobs.finalize.steps.find(step=>step.run==='node _ci/suites/release/sign-linux.mjs');
  assert.equal(sign.env.VERSION,'${{ needs.reserve.outputs.tag }}');
});


test('checks use frozen scripts and the pass recorder waits for every native result',()=>{
  for(const suite of fs.readdirSync(suites,{withFileTypes:true}).filter(dir=>dir.isDirectory() && fs.existsSync(path.join(suites,dir.name,'ci.yml')))) {
    const workflow=YAML.parse(fs.readFileSync(path.join(suites,suite.name,'ci.yml'),'utf8'));
    for(const [name,job] of Object.entries(workflow.jobs).filter(([name])=>name.startsWith('check-'))) {
      assert.equal(job.steps.find(step=>step.with?.path==='_ci').with.ref,suiteRef);
      assert.ok(workflow.jobs['reused-checks'].needs.includes(name));
      assert.equal(job.steps.some(step=>step.id==='receipt'),false);
    }
    assert.match(workflow.jobs['reused-checks'].if,/always\(\)/);
    assert.ok(workflow.jobs['reused-checks'].steps.some(step=>step.run==='node _ci/suites/reuse.mjs publish'));
  }
});

test('every Windows suite command and PowerShell composite step suppresses profiles and interaction',()=>{
  function safe(shell,where) {
    if(shell?.includes('${{')){const match=shell.match(/windows-latest' && '((?:[^']|'')*)' \|\|/);assert.ok(match,where);shell=match[1].replaceAll("''", "'");}
    assert.match(shell || '',/^(?:pwsh|powershell)\s/,where);
    assert.match(shell,/-NoProfile\b/i,where);assert.match(shell,/-NonInteractive\b/i,where);
  }
  for(const suite of fs.readdirSync(suites,{withFileTypes:true}).filter(d=>d.isDirectory() && fs.existsSync(path.join(suites,d.name,'ci.yml')))) {
    const workflow=YAML.parse(fs.readFileSync(path.join(suites,suite.name,'ci.yml'),'utf8'));
    for(const [name,job] of Object.entries(workflow.jobs))if(/windows|matrix\./.test(String(job['runs-on'])))for(const step of job.steps || [])if(step.run)safe(step.shell || job.defaults?.run?.shell || workflow.defaults?.run?.shell,`${suite.name}/${name}`);
  }
  const actions=path.join(suites,'../actions');
  for(const dir of fs.readdirSync(actions)) {
    const file=path.join(actions,dir,'action.yml');if(!fs.existsSync(file))continue;
    const action=YAML.parse(fs.readFileSync(file,'utf8'));
    for(const step of action.runs?.steps || [])if(/^pwsh\b|^powershell\b/.test(step.shell || ''))safe(step.shell,file);
  }
});


test('matrix display names and cache provenance identify only toolchain and target',()=>{
  for(const suite of ['go','rust','c','cmake','dotnet','python']) {
    const workflow=YAML.parse(fs.readFileSync(path.join(suites,suite,'ci.yml'),'utf8'));
    for(const runner of ['ubuntu-latest','windows-latest'])assert.equal(workflowJobName(workflow,runner==='windows-latest'?'check-test-windows':'check-test-linux'),nativeJob(`${suite}.test`,runner));
  }
  // A web app's tests are a job per npm package, named for its folder.
  const web=YAML.parse(fs.readFileSync(path.join(suites,'web-app/ci.yml'),'utf8'));
  assert.equal(web.jobs['check-test'].strategy.matrix,'${{ fromJSON(github.event.plan.outputs.test-packages || needs.scope.outputs.test-packages) }}');
  assert.equal(nativeJob('web-app.test','frontend'),'check-test (frontend)');
  assert.equal(workflowJobName(web,'check-test',{package:'.'}),'check-test (.)');
  assert.throws(()=>workflowJobName(web,'check-test'),/needs its matrix values/);
  const release=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8'));
  assert.equal(release.jobs.build.name,'build (${{ matrix.toolchain }}, ${{ matrix.target || matrix.runner }})');
  assert.equal(release.jobs['check-build'].name,'check-build (${{ matrix.toolchain }}, ${{ matrix.target || matrix.runner }})');
});

// A step's Forgejo token for another repository comes from the step before it, from the job's
// own identity (actions/forgejo-token, SES-267): nothing reads a stored token.
const tokenWorkflows=()=>[
  ...fs.readdirSync(suites,{withFileTypes:true}).filter(d=>d.isDirectory()).flatMap(d=>fs.readdirSync(path.join(suites,d.name)).filter(f=>f.endsWith('.yml')).map(f=>path.join(suites,d.name,f))),
  ...['suite-upkeep','tofu-providers','home-sync'].map(name=>path.join(suites,'..','.forgejo','workflows',`${name}.yml`)),
];
const tokenOf=(job,step)=>{
  const refs=Object.values(step.env || {}).join(' ').match(/steps\.([\w-]+)\.outputs\.token/g) || [];
  return refs.map(ref=>job.steps.find(s=>s.id===ref.split('.')[1]));
};
test('no workflow reads a stored Forgejo token',()=>{
  for(const file of tokenWorkflows())assert.doesNotMatch(fs.readFileSync(file,'utf8'),/PIPELINE_DISPATCH_TOKEN/,file);
});
test('each Forgejo token is made, in a job with its identity, just before the step that uses it',()=>{
  for(const file of tokenWorkflows()) {
    for(const [name,job] of Object.entries(YAML.parse(fs.readFileSync(file,'utf8')).jobs)) {
      const steps=job.steps || [];
      steps.forEach((step,i)=>{
        for(const maker of tokenOf(job,step)) {
          assert.ok(maker && /actions\/forgejo-token(@main)?$/.test(maker.uses),`${file} ${name}: ${step.run || step.name}`);
          assert.equal(job['enable-openid-connect'],true,`${file} ${name}`);
          assert.equal(steps.indexOf(maker),i-1,`${file} ${name}: ${maker.id} isn't the step before ${step.run || step.name}`);
          // A step that takes the token only sometimes makes it only then.
          if(!/&&\s*steps\./.test(Object.values(step.env).join(' ')))assert.equal(maker.if,step.if,`${file} ${name}: ${maker.id} runs when its step does`);
        }
      });
    }
  }
});
test('every pin publisher and dependency PR writes with a write token',()=>{
  const access=(file,match,variable)=>{
    const jobs=YAML.parse(fs.readFileSync(path.join(suites,file),'utf8')).jobs;
    const found=Object.values(jobs).flatMap(job=>(job.steps || []).filter(step=>match.test(step.run || '')).map(step=>[job,step]));
    assert.ok(found.length,`${file}: ${match}`);
    for(const [job,step] of found) {
      assert.match(step.env?.[variable] || '',/steps\.[\w-]+\.outputs\.token/,`${file}: ${step.run}`);
      assert.equal(tokenOf(job,step)[0].with?.access,'write',`${file}: ${step.run}`);
    }
  };
  for(const suite of ['cluster-service','web-app','release'])access(`${suite}/ci.yml`,/(?:cluster-service\/pin|web-app\/deploy|release\/deploy)\.mjs/,'PIN_TOKEN');
  access('go/dependencies.yml',/^node _ci\/suites\/go\/dependencies\.mjs$/,'TOKEN');
  for(const suite of ['web-app','release'])access(`${suite}/dependencies.yml`,/^node _ci\/suites\/packages\.mjs take-up$/,'TOKEN');
});
// A PC's failed install once held back auth's image for three releases, since the deploy
// waited on home-sync (PIPT-64): publishing alone starts the deploy, the downstream
// workflows and the PCs.
test('a release publishes and dispatches once, and only the PCs wait on publishing',()=>{
  const jobs=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8')).jobs;
  // A landing's batch publishes and delivers its own releases (release/batch.mjs, MQ-11).
  assert.equal(jobs.publish.if,"needs.finalize.outputs.ready == 'true' && needs.finalize.outputs.batch != 'true'");
  assert.ok(jobs.publish.steps.some(step=>step.run==='node _ci/suites/release.mjs publish'));
  assert.equal(jobs.dispatch,undefined);
  // deliver (at-update, AHT-231) for a repository with the app topic, with nothing waiting on
  // it. home-sync installs no release: no job of the release starts it.
  assert.deepEqual(jobs.deliver.needs.filter(need=>need!=='scope'),['finalize','publish']);
  assert.equal(jobs.deliver.if,"needs.finalize.outputs.ready == 'true' && needs.finalize.outputs.app == 'true' && needs.finalize.outputs.batch != 'true'");
  assert.equal(jobs.finalize.outputs.app,'${{ steps.complete.outputs.app }}');
  for(const [name,job] of Object.entries(jobs))assert.ok(name==='deliver-prune' || ![job.needs].flat().includes('deliver'),name);
  assert.equal(jobs.pcs,undefined);assert.equal(jobs['pcs-prune'],undefined);assert.equal(jobs.finalize.outputs['home-sync'],undefined);
});
// A called workflow, or an action named by @main, is read from main when its job starts, so
// a change merged during a release reached it: at-tmux's release published, then failed on
// every PC, its delivery workflow deleted mid-run (PIPT-69). Every job after a suite's first
// runs the pipeline-templates commit that job checked out.
test('a started run reads pipeline-templates at one commit throughout',()=>{
  for(const suite of fs.readdirSync(suites,{withFileTypes:true}).filter(d=>d.isDirectory() && d.name!=='node_modules'))
    for(const file of fs.readdirSync(path.join(suites,suite.name)).filter(f=>f.endsWith('.yml'))) {
      const where=`${suite.name}/${file}`,jobs=Object.entries(YAML.parse(fs.readFileSync(path.join(suites,suite.name,file),'utf8')).jobs);
      for(const [index,[name,job]] of jobs.entries()) {
        assert.equal(job.uses,undefined,`${where} ${name} calls a workflow`);
        for(const step of job.steps ?? []) {
          assert.ok(!String(step.uses ?? '').startsWith('romaine-life/pipeline-templates/'),`${where} ${name}: ${step.uses}`);
          if(step.with?.repository!=='romaine-life/pipeline-templates')continue;
          if(index===0)assert.equal(step.with.ref,"${{ vars.CI_SUITES_REF || 'main' }}",`${where} ${name}`);
          // The first job (scope; go/group.yml's plan) names the commit every later job reads.
          // A PR check job's is the plan's in a run anvil started (MQ-12).
          else assert.equal(step.with.ref,file==='ci.yml' && name.startsWith('check-') ? suiteRef : `\${{ needs.${jobs[0][0]}.outputs.suite-sha }}`,`${where} ${name}`);
        }
      }
    }
});
// home-sync.yml starts the PCs' home-sync runs after a configuration merge and fast-forwards
// the NAS checkout of the home profile; it publishes and delivers no release (AHT-231). A
// caller's claude-folder gets its whole history checked out, which home-sync.mjs reads for the
// files changed since its last delivered push (runMode).
test('home-sync.yml starts the PCs after a configuration merge and takes no release',()=>{
  const workflow=YAML.parse(fs.readFileSync(path.join(suites,'..','.forgejo','workflows','home-sync.yml'),'utf8'));
  assert.deepEqual(Object.keys(workflow.on.workflow_call.inputs).sort(),['claude-folder','config-merge','update-home-checkout']);
  assert.equal(workflow.on.workflow_call.inputs['claude-folder'].default,'');
  assert.deepEqual(Object.keys(workflow.jobs),['pcs']);
  const run=workflow.jobs.pcs.steps.at(-1),repo=workflow.jobs.pcs.steps.at(-2);
  assert.equal(run.run,'node _ci/suites/release/home-sync.mjs');
  assert.deepEqual(run.env,{CLAUDE_FOLDER:'${{ inputs.claude-folder }}',REPO_DIR:'_repo',TOKEN:'${{ secrets.GITHUB_TOKEN }}'});
  assert.equal(repo.uses,'actions/checkout@v4');assert.equal(repo.if,"inputs.claude-folder != ''");
  assert.deepEqual(repo.with,{path:'_repo','fetch-depth':0,'persist-credentials':false});
});
// Forgejo gives a called workflow's job no identity token, whatever either side asks for
// (at-update's run 180: "the job needs enable-openid-connect: true for its SSH certificate"),
// so the delivery is a job of the suite's own workflow, like publish and finalize.
test("an app's delivery is the suite's own job, with the job identity its certificate comes from",()=>{
  const jobs=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8')).jobs,job=jobs.deliver;
  assert.equal(job.uses,undefined);assert.equal(job.secrets,undefined);assert.equal(job.name,undefined);
  assert.equal(job['enable-openid-connect'],true);
  assert.deepEqual(job['runs-on'],['linux','cluster']);
  assert.equal(job['timeout-minutes'],30);
  // The image home-sync.yml's job runs in, on the same runner.
  const homeSync=YAML.parse(fs.readFileSync(path.join(suites,'..','.forgejo','workflows','home-sync.yml'),'utf8')).jobs.pcs;
  assert.deepEqual(job.container,homeSync.container);
  // The repository first, which the suites' setup reads (packages sign-in), as in publish.
  const repo=job.steps[0],checkout=job.steps[1],run=job.steps.at(-1);
  assert.equal(repo.uses,'actions/checkout@v4');assert.equal(repo.with.repository,undefined);assert.equal(repo.with.ref,'${{ inputs.source-sha || github.sha }}');
  assert.equal(checkout.with.repository,'romaine-life/pipeline-templates');assert.equal(checkout.with.ref,'${{ needs.scope.outputs.suite-sha }}');assert.equal(checkout.with.path,'_ci');
  assert.ok(job.needs.includes('scope'));
  assert.equal(run.run,'node _ci/suites/release/deliver.mjs');
  assert.deepEqual(run.env,{TOKEN:'${{ secrets.GITHUB_TOKEN }}',VERSION:'${{ needs.finalize.outputs.tag }}'});
  assert.ok(fs.existsSync(path.join(suites,'release/deliver.mjs')));
  // The old release files are pruned by a job after it, which a failed cleanup fails alone.
  const prune=jobs['deliver-prune'];
  assert.deepEqual(prune.needs,['scope','deliver']);
  assert.equal(prune.steps.at(-1).uses,'./_ci/actions/prune-releases');
  assert.deepEqual(prune.steps.at(-1).with,{token:'${{ secrets.GITHUB_TOKEN }}'});
});
// Two jobs of one name in one run write one commit status, which broke release reports
// (SES-318): strip-owner follows home-sync.yml's PC runs by their name, pcs (agent-tools
// pr/pcs.go), and an app's delivery by its own, deliver. Nothing calls a deliver workflow
// any more, and the release suite has no pcs job.
test('only home-sync.yml has a job named pcs',()=>{
  const workflows=path.join(suites,'..','.forgejo','workflows');
  // deliver.yml delivers a landing's batch (MQ-11): dispatched on main, where its job has an
  // identity, never called, as the deliver.yml before the suite's deliver job was (AHT-231).
  assert.deepEqual(Object.keys(YAML.parse(fs.readFileSync(path.join(workflows,'deliver.yml'),'utf8')).on),['workflow_dispatch']);
  const files=[...fs.readdirSync(workflows).map(file=>path.join(workflows,file)),
    ...fs.readdirSync(suites,{withFileTypes:true}).filter(d=>d.isDirectory() && d.name!=='node_modules').flatMap(d=>fs.readdirSync(path.join(suites,d.name)).filter(f=>f.endsWith('.yml')).map(f=>path.join(suites,d.name,f)))];
  const named=[];
  for(const file of files) {
    const text=fs.readFileSync(file,'utf8');
    assert.doesNotMatch(text,/workflows\/deliver\.yml/,file);
    for(const [name,job] of Object.entries(YAML.parse(text).jobs || {}))if(name==='pcs' || job.name==='pcs')named.push(path.basename(file));
  }
  assert.deepEqual(named.sort(),['home-sync.yml']);
});
test("a PR's image check stamps the tag its merge would take and keeps the image for that merge to publish",()=>{
  for(const [suite,kind] of [['web-app','web'],['cluster-service','cluster']]) {
    const jobs=YAML.parse(fs.readFileSync(path.join(suites,suite,'ci.yml'),'utf8')).jobs;
    const version=jobs.scope.steps.find(step=>step.id==='version');
    assert.equal(version.uses,'./_ci/actions/release-version',suite);assert.match(version.if,/github.event_name == 'pull_request'/);
    assert.equal(jobs.scope.steps.find(step=>step.run===`node _ci/suites/cluster-service/prior-image.mjs attest ${kind}`).env.VERSION,'${{ steps.version.outputs.next }}');
    assert.equal(jobs.scope.outputs['check-version'],'${{ steps.version.outputs.next }}');
    const steps=jobs['check-image'].steps,check=steps.findIndex(step=>step.run===`node _ci/suites/${suite}/image.mjs check`),keep=steps.findIndex(step=>step.uses==='forgejo/upload-artifact@v4');
    assert.equal(steps[check].env.VERSION,either('check-version'));
    assert.ok(check>=0 && keep>check,suite);assert.equal(steps[keep].with.name,'check-image');assert.equal(steps[keep].with.path,'.ci-image/');
    assert.equal(jobs.publish.steps.find(step=>step.run===`node _ci/suites/${suite}/image.mjs publish`).env.TOKEN,'${{ secrets.GITHUB_TOKEN }}');
  }
});

test('every image build can sign in for our Go modules on Forgejo (PIPT-61)',()=>{
  for(const suite of ['cluster-service','web-app','release']) {
    const found=Object.values(YAML.parse(fs.readFileSync(path.join(suites,suite,'ci.yml'),'utf8')).jobs).flatMap(job=>(job.steps || []).filter(step=>/^node _ci\/suites\/[\w-]+\/image\.mjs /.test(step.run || '')).map(step=>[job,step]));
    assert.ok(found.length>=2,suite);
    for(const [job,step] of found) {
      assert.match(step.env?.PRIVATE_GO_TOKEN || '',/^\$\{\{ steps\.[\w-]+\.outputs\.token \}\}$/,`${suite}: ${step.run}`);
      assert.equal(tokenOf(job,step)[0]?.with?.access,'read',`${suite}: ${step.run}`);
    }
  }
});

test("a release's joined image is attested by its scope, kept by check-package and published by its merge",()=>{
  const jobs=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8')).jobs;
  const attest=jobs.scope.steps.find(step=>step.run==='node _ci/suites/cluster-service/prior-image.mjs attest ${{ steps.scope.outputs.joined-image }}');
  assert.equal(attest.env.VERSION,'${{ steps.version.outputs.next }}');assert.match(attest.if,/joined-image != ''/);
  const steps=jobs['check-package'].steps,check=steps.findIndex(step=>step.run==='node _ci/suites/release/image.mjs check'),keep=steps.findIndex(step=>step.uses==='forgejo/upload-artifact@v4');
  assert.equal(steps[check].env.VERSION,either('check-version'));
  assert.ok(check>=0 && keep>check);assert.equal(steps[keep].with.name,'check-image');assert.equal(steps[keep].with.path,'.ci-image/');
  for(const job of ['finalize','module'])assert.equal(jobs[job].steps.find(step=>step.run==='node _ci/suites/release/image.mjs publish').env.TOKEN,'${{ secrets.GITHUB_TOKEN }}',job);
  // A module's joined image is checked, and kept, by the cluster-service suite.
  const cluster=YAML.parse(fs.readFileSync(path.join(suites,'cluster-service/ci.yml'),'utf8')).jobs.scope.steps.find(step=>step.id==='version');
  assert.doesNotMatch(cluster.if,/joined-image/);assert.match(cluster.if,/cluster-image-check == 'true'/);
});

test("a joined image beside an external part alone is versioned, checked, kept, published and staged with no build of the release's own",()=>{
  const jobs=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8')).jobs;
  // The scope stamps the tag its merge would take for the image, and attests a build only when there is one.
  assert.match(jobs.scope.steps.find(step=>step.id==='version').if,/steps\.plan\.outputs\.local-part == 'true'/);
  assert.match(jobs.scope.steps.find(step=>step.run==='node _ci/suites/release/prior-build.mjs attest').if,/steps\.plan\.outputs\.has-local == 'true'/);
  assert.equal(jobs.scope.outputs['local-part'],'${{ steps.plan.outputs.local-part }}');
  // check-package runs after check-build, or with it skipped, and only its image check runs without builds.
  const pkg=jobs['check-package'];
  assert.match(pkg.if,/^always\(\) && !cancelled\(\) && /);assert.match(pkg.if,/needs\.check-build\.result != 'failure'/);assert.match(pkg.if,/local-part == 'true'/);
  for(const run of ['node _ci/suites/release/assemble.mjs','node _ci/suites/release/sign-linux.mjs','node _ci/suites/release/metadata.mjs'])assert.equal(pkg.steps.find(step=>step.run===run).if,hasLocal,run);
  assert.equal(pkg.steps.find(step=>step.uses==='forgejo/download-artifact@v4').if,hasLocal);
  assert.equal(pkg.steps.find(step=>step.run==='node _ci/suites/release/image.mjs check').if,undefined);
  // The merge's finalize publishes the image and stages its image.txt as the release's own part.
  for(const run of ['node _ci/suites/release/image.mjs publish','node _ci/suites/release/protocol.mjs stage'])assert.match(jobs.finalize.steps.find(step=>step.run===run).if,/local-part == ''true''|local-part == 'true'/,run);
  assert.match(jobs.finalize.steps.find(step=>step.run==='node _ci/suites/release/assemble.mjs').if,/has-local/);
});
test('each release job that can leave the release status pending fails it when the run fails (PIPT-79)',()=>{
  const release=YAML.parse(fs.readFileSync(path.join(suites,'release/ci.yml'),'utf8'));
  for(const name of ['reserve','build','finalize']) {
    const last=release.jobs[name].steps.at(-1);
    assert.deepEqual(last,{run:'node _ci/suites/release/protocol.mjs abandon',if:'failure()',env:{TOKEN:'${{ secrets.GITHUB_TOKEN }}'}},name);
  }
});

// An Actions expression as Forgejo's runner reads it (act's exprparser): && and || give an
// operand, a missing property is null, and == between unlike types compares them as numbers,
// so null == '' holds (both are 0). A condition with no status function runs after success()
// on the runner and after always() on the server, as act's EvaluateIf does; a step's success()
// is its job's so far (step).
function evaluate(expression,context,{server=false,step=false}={}) {
  const tokens=[],lexer=/\s*(?:(\|\||&&|==|!=|!|\(|\)|,)|('(?:[^']|'')*')|([A-Za-z_][\w-]*(?:\.[\w-]+)*)|(\d+))/y;
  for(let m;lexer.lastIndex<expression.length && (m=lexer.exec(expression));)tokens.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  assert.equal(lexer.lastIndex,expression.length,`can't read ${expression}`);
  let at=0,status=false;
  const truthy=value=>!(value===null || value===false || value===0 || value==='' || Number.isNaN(value));
  const number=value=>value===null ? 0 : typeof value==='boolean' ? Number(value) : typeof value==='number' ? value : typeof value==='string' ? (value==='' ? 0 : /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : NaN) : NaN;
  const equal=(a,b)=>typeof a===typeof b && (a===null)===(b===null) ? (typeof a==='string' ? a.toLowerCase()===b.toLowerCase() : a===b) : number(a)===number(b);
  const needs=Object.values(context.needs || {});
  const calls={
    always:()=>true,cancelled:()=>context.cancelled===true,
    success:()=>context.cancelled!==true && (step || needs.every(need=>need.result==='success')),failure:()=>!step && needs.some(need=>need.result==='failure'),
    format:(text,...args)=>text.replace(/\{(\d+)\}/g,(_,index)=>String(args[index] ?? '')),
    contains:(text,part)=>String(text ?? '').toLowerCase().includes(String(part).toLowerCase()),
  };
  const lookup=name=>name.split('.').reduce((value,key)=>value!==null && typeof value==='object' && key in value ? value[key] : null,context);
  const primary=()=>{
    const token=tokens[at++];
    if(token==='('){const value=or();assert.equal(tokens[at++],')');return value;}
    if(token==='!')return !truthy(primary());
    if(token.startsWith("'"))return token.slice(1,-1).replaceAll("''","'");
    if(/^\d/.test(token))return Number(token);
    if(token in {null:1,true:1,false:1})return JSON.parse(token);
    if(tokens[at]==='(') {
      at++;const args=[];
      while(tokens[at]!==')'){args.push(or());if(tokens[at]===',')at++;}
      at++;
      if(['always','cancelled','success','failure'].includes(token))status=true;
      assert.ok(calls[token],`no function ${token}`);return calls[token](...args);
    }
    return lookup(token);
  };
  const compare=()=>{let left=primary();while(['==','!='].includes(tokens[at])){const op=tokens[at++],right=primary();left=equal(left,right)===(op==='==');}return left;};
  const and=()=>{let left=compare();while(tokens[at]==='&&'){at++;const right=compare();left=truthy(left) ? right : left;}return left;};
  const or=()=>{let left=and();while(tokens[at]==='||'){at++;const right=and();left=truthy(left) ? left : right;}return left;};
  const value=or();
  return truthy(value) && (status || (server ? true : calls.success()));
}
// The condition a native run read before MQ-12: each either term its scope side alone, and the
// status guard a job without always() had in its implicit success().
const nativeOnly=expression=>expression
  .replace(/\(github\.event\.plan\.outputs\.([\w-]+) (==|!=) ('[^']*') \|\| needs\.scope\.outputs\.\1 \2 \3\)/g,'needs.scope.outputs.$1 $2 $3')
  .replace(/\(github\.event\.plan\.outputs\.([\w-]+) \|\| needs\.scope\.outputs\.\1\) (==|!=) ''/g,"needs.scope.outputs.$1 $2 ''")
  .replace("github.event_name == 'pull_request' && !cancelled() && (github.event.plan || needs.scope.result == 'success') && ","github.event_name == 'pull_request' && ")
  .replace("(github.event.plan || needs.scope.result == 'success')","needs.scope.result == 'success'");
// A job runs when the server's reading and the runner's both hold.
const runs=(expression,context)=>evaluate(expression,context,{server:true}) && evaluate(expression,context);
// Every combination of the outputs a condition reads: each value it compares with, another, and none.
function outputCases(expression) {
  const domains={};
  for(const [,name,value] of expression.matchAll(/outputs\.([\w-]+)(?: \|\| needs\.scope\.outputs\.[\w-]+\))? [!=]= '([^']*)'/g))(domains[name]??=new Set(['','other'])).add(value);
  let cases=[{}];
  for(const [name,values] of Object.entries(domains))cases=cases.flatMap(partial=>[...values].map(value=>({...partial,[name]:value})));
  return cases;
}
const prChecks=function*(){
  for(const suite of fs.readdirSync(suites,{withFileTypes:true}).filter(d=>d.isDirectory() && fs.existsSync(path.join(suites,d.name,'ci.yml')))) {
    const workflow=YAML.parse(fs.readFileSync(path.join(suites,suite.name,'ci.yml'),'utf8'));
    for(const [name,job] of Object.entries(workflow.jobs).filter(([name])=>name.startsWith('check-')))yield {suite:suite.name,name,job,workflow};
  }
};

// During MQ-12's expand a suite's PR check jobs run in two kinds of pull_request run: the native
// one a push starts, whose scope job decides, and the one anvil starts through Forgejo's
// suite-runs route with only the jobs it names and its plan as github.event.plan, where scope is
// skipped. Each job and each of its steps must read the same outputs the same way in both, and a
// native run exactly as it did before.
test('every PR check job and step runs in a native run as before, and in a started run as its plan says',()=>{
  let compared=0;
  for(const {suite,name,job,workflow} of prChecks()) {
    const where=`${suite}/${name}`;
    // A job after a skipped scope is still decided by its condition: it has a status function,
    // and stands in for the implicit success() with scope's own result, or the plan in its place.
    assert.match(job.if,/!cancelled\(\) && (?:.* && )?\(github\.event\.plan \|\| needs\.scope\.result == 'success'\) && /,where);
    // Every read of a scope output reads the plan's first.
    const text=JSON.stringify(job);
    for(const read of text.matchAll(/needs\.scope\.outputs\.([\w-]+)/g)) {
      const before=text.slice(0,read.index),output=read[1];
      assert.ok(output in workflow.jobs.scope.outputs,`${where} reads ${output}, which scope doesn't give`);
      assert.ok(before.endsWith(output==='suite-sha' ? 'github.event.plan.suites_sha || ' : `github.event.plan.outputs.${output} || `) || new RegExp(`github\\.event\\.plan\\.outputs\\.${output} [!=]= '[^']*' \\|\\| $`).test(before),`${where} reads scope's ${output} without the plan's`);
    }
    const needs=[job.needs].flat().filter(Boolean);
    const conditions=[['job',job.if],...job.steps.filter(step=>/outputs\./.test(String(step.if ?? ''))).map(step=>[step.run || step.uses,step.if])];
    for(const [what,expression] of conditions) {
      const before=nativeOnly(expression),read=what==='job' ? runs : (condition,context)=>evaluate(condition,context,{step:true});
      for(const outputs of outputCases(expression))for(const other of needs.includes('check-build') ? ['success','skipped','failure'] : [null]) {
        const others=other ? {'check-build':{result:other,outputs:{}}} : {};
        const event={pull_request:{number:1}};
        const native={github:{event_name:'pull_request',event},needs:{scope:{result:'success',outputs},...others}};
        const started={github:{event_name:'pull_request',event:{...event,plan:{suites_sha:'a'.repeat(40),outputs}}},needs:{scope:{result:'skipped',outputs:{}},...others}};
        const label=`${where} ${what} ${JSON.stringify(outputs)} ${other ?? ''}`;
        assert.equal(read(expression,native),read(before,native),`${label}: a native run reads it as before`);
        assert.equal(read(expression,started),read(before,native),`${label}: a started run reads its plan as a native run reads scope`);
        compared++;
      }
      if(what!=='job')continue;
      // A native run whose scope failed starts no check, even when scope set the outputs before
      // a later step of it failed (an attest step); nor does a cancelled run of either kind.
      let held=0;
      for(const outputs of [{},...outputCases(expression)])for(const other of needs.includes('check-build') ? ['success','skipped'] : [null]) {
        const others=other ? {'check-build':{result:other,outputs:{}}} : {};
        held+=read(before,{github:{event_name:'pull_request',event:{}},needs:{scope:{result:'success',outputs},...others}});
        const failed={github:{event_name:'pull_request',event:{}},needs:{scope:{result:'failure',outputs},...others}};
        assert.equal(runs(expression,failed),false,`${where} after a failed scope with ${JSON.stringify(outputs)}`);
        assert.equal(runs(expression,failed),runs(before,failed),`${where} after a failed scope, as before`);
        assert.equal(runs(expression,{cancelled:true,github:{event_name:'pull_request',event:{}},needs:{scope:{result:'success',outputs},...others}}),false,`${where} cancelled`);
        assert.equal(runs(expression,{cancelled:true,github:{event_name:'pull_request',event:{plan:{outputs}}},needs:{scope:{result:'skipped',outputs:{}},...others}}),false,`${where} cancelled, started`);
      }
      // Among those, outputs that would start it had scope succeeded.
      assert.ok(held>0,`${where}: no outputs start it`);
    }
    // The suites are read at the plan's commit in a started run, and at scope's in a native one.
    const ref=`(${job.steps.find(step=>step.with?.path==='_ci').with.ref.replace(/^\$\{\{\s*|\s*\}\}$/g,'')})`;
    assert.equal(evaluate(`${ref} == 'b'`,{github:{event:{plan:{suites_sha:'b',outputs:{}}}},needs:{scope:{result:'skipped',outputs:{}}}},{server:true}),true,where);
    assert.equal(evaluate(`${ref} == 'c'`,{github:{event:{}},needs:{scope:{result:'success',outputs:{'suite-sha':'c'}}}},{server:true}),true,where);
  }
  assert.ok(compared>200,`${compared} comparisons`);
});

// The jobs a started run replaces, scope and the reuse recorder, are skipped there, and a native
// run's are as they were.
test("a started run's scope and reused-checks are skipped, and a native run's read as before",()=>{
  for(const suite of fs.readdirSync(suites,{withFileTypes:true}).filter(d=>d.isDirectory() && fs.existsSync(path.join(suites,d.name,'ci.yml')))) {
    const jobs=YAML.parse(fs.readFileSync(path.join(suites,suite.name,'ci.yml'),'utf8')).jobs;
    for(const name of ['scope','reused-checks']) {
      const expression=jobs[name].if,where=`${suite.name}/${name}`;
      const before=expression.replace(/ && !github\.event\.plan$/,'').replace(/^\((.*)\)$/,'$1');
      assert.notEqual(before,expression,where);
      const repository={default_branch:'main'};
      for(const github of [{event_name:'pull_request',ref:'refs/pull/1/head',event:{repository}},{event_name:'push',ref:'refs/heads/main',event:{repository}},{event_name:'push',ref:'refs/heads/topic',event:{repository}}])
        for(const fingerprints of ['{}','{"a":1}']) {
          const native={github,needs:{scope:{result:'success',outputs:{fingerprints}}}};
          assert.equal(runs(expression,native),runs(before,native),`${where} ${github.event_name} ${github.ref}`);
          const started={github:{...github,event_name:'pull_request',event:{repository,plan:{outputs:{}}}},needs:{scope:{result:'skipped',outputs:{}}}};
          assert.equal(runs(expression,started),false,`${where} in a started run`);
        }
    }
  }
});
