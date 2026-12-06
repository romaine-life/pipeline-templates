import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import {capture, run} from '../lib.mjs';
import {tool} from '../tools.mjs';
import {goEnvironment} from './environment.mjs';
import {goCompanions} from './companions.mjs';
import {goParts, goReleaserBuilds, goReleaserConfig, unreleasedCommands, unstampedBuilds} from './goreleaser.mjs';
import {mingwRuntimeImports} from '../mingw.mjs';

export {mingwRuntimeImports};

// GoReleaser builds this job's builds from .goreleaser.yaml. It wants its output folder empty
// and dist/ may already hold staged dependencies, so it writes to a folder of its own, and the
// programs and DLLs it lists in artifacts.json move to dist/ (the DLLs' C headers stay behind).
export async function buildGo(part=process.env.RELEASE_PART || 'go') {
  goEnvironment();
  // A pull request's check-build builds in a go.work with its upstream companions (companions.mjs),
  // as go/test.mjs tests in, so it builds as the set would land (MQ-31). A merge's release has none.
  const work=await goCompanions();
  if (work) process.env.GOWORK=work;
  const builds=goReleaserBuilds(),missing=unreleasedCommands(builds);
  if (missing.length) throw new Error(`${goReleaserConfig} builds no program from ${missing.join(', ')}`);
  const unstamped=unstampedBuilds(builds);
  if (unstamped.length) throw new Error(`${goReleaserConfig}: a build doesn't carry the release's VERSION:\n${unstamped.join('\n')}`);
  const selected=goParts(builds).find(p=>p.part===part);
  if (!selected) throw new Error(`${goReleaserConfig} has no builds for the ${part} release job`);
  fs.mkdirSync('dist',{recursive:true});
  const temp=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(),'goreleaser-'));
  try {
    const config=YAML.parseDocument(fs.readFileSync(goReleaserConfig,'utf8'),{merge:true});
    config.set('dist',path.join(temp,'dist'));
    fs.writeFileSync(path.join(temp,'goreleaser.yaml'),String(config));
    run(await tool('goreleaser'),['build','--snapshot','--clean','--parallelism','1','--config',path.join(temp,'goreleaser.yaml'),...selected.ids.flatMap(id=>['--id',id])]);
    for (const artifact of JSON.parse(fs.readFileSync(path.join(temp,'dist','artifacts.json'),'utf8'))) {
      if (!['Binary','C Shared Library'].includes(artifact.type)) continue;
      const asset=path.basename(artifact.path);
      if (fs.existsSync(`dist/${asset}`)) throw new Error(`duplicate Go release asset: ${asset}`);
      fs.copyFileSync(artifact.path,`dist/${asset}`);
      if (artifact.type==='C Shared Library') {
        const runtime=mingwRuntimeImports(capture('objdump',['-p',`dist/${asset}`],{maxBuffer:1<<28}));
        if (runtime.length) throw new Error(`${asset} needs ${runtime.join(', ')}, which nothing ships beside it`);
      }
      // A js/wasm binary runs only beside the wasm_exec.js of the Go that built it.
      if (artifact.goos==='js' && !fs.existsSync('dist/wasm_exec.js')) {
        fs.copyFileSync(path.join(capture('go',['env','GOROOT']),'lib','wasm','wasm_exec.js'),'dist/wasm_exec.js');
      }
    }
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
}
if (process.argv[1]?.replaceAll('\\','/').endsWith('/go/build.mjs')) await buildGo();
