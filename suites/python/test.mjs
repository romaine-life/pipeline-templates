import path from 'node:path';
import {capture, kept, run} from '../lib.mjs';
import {pythonProjects} from '../conventions.mjs';
import {generate} from '../generated/generate.mjs';
export function pythonEnvironment(project) {
  const repo=(process.env.GITHUB_REPOSITORY || path.basename(process.cwd())).replace(/[^\w.-]/g,'-');
  const version=capture('python',['--version']).replace(/[^\w.-]/g,'-');
  process.env.UV_CACHE_DIR=kept('uv');
  process.env.UV_PROJECT_ENVIRONMENT=kept(`python/${repo}/${version}/${project.replace(/[^\w.-]/g,'-')}/${process.env.GITHUB_JOB || 'local'}`);
}
if (process.argv[1]?.endsWith('/python/test.mjs') || process.argv[1]?.endsWith('\\python\\test.mjs')) {
  // The repository's generated files, which its tests read from GENERATED (generated/generate.mjs).
  const generated=generate();
  if (generated) process.env.GENERATED=generated;
  for (const cwd of pythonProjects()) {
    pythonEnvironment(cwd);
    run('uv',['sync','--frozen','--all-groups'],{cwd});
    // CI checks pipeline-templates out into _ci/ inside the repository; it isn't the repository's code.
    run('uv',['run','--frozen','ruff','check','--config',"extend-exclude = ['_ci']",'.'],{cwd});
    run('uv',['run','--frozen','ruff','format','--check','--config',"extend-exclude = ['_ci']",'.'],{cwd});
    run('uv',['run','--frozen','pytest','--ignore=_ci'],{cwd});
  }
}
