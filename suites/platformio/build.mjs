// The platformio suite's build (PIPT-87): each PlatformIO project, a folder holding a
// platformio.ini (conventions.mjs), builds every environment it declares, four jobs at a time,
// with the PlatformIO tools.mjs pins, which the pinned uv runs from PyPI through Artifact Keeper.
// PlatformIO reads its registry through Artifact Keeper too (registry.py), and keeps the
// platforms, toolchains and frameworks a project names in its core folder in the runner's cache,
// so each of their versions is fetched once per runner.
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {kept, run, suites} from '../lib.mjs';
import {platformioProjects} from '../conventions.mjs';
import {platformio} from '../tools.mjs';

export function build(projects = platformioProjects()) {
  if (!projects.length) throw new Error('the platformio suite runs on a repository with a platformio.ini, and this one has none');
  const env = {PLATFORMIO_CORE_DIR: kept('platformio'), UV_CACHE_DIR: kept('uv'), PLATFORMIO_SETTING_ENABLE_TELEMETRY: 'No', PLATFORMIO_DISABLE_UPGRADE_CHECK: 'true'};
  // --no-project: PlatformIO runs on its own, whatever Python project the repository holds.
  const pio = ['run', '--no-project', '--with', `platformio==${platformio}`, 'python', path.join(suites, 'platformio', 'registry.py')];
  for (const dir of projects) run('uv', [...pio, 'run', '--project-dir', dir, '--jobs', '4'], {env});
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build();
