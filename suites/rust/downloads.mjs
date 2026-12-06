// What a repository's release downloads for its Windows build (release/dependencies.json:
// shows' libmpv-2.dll), on PATH for its Windows tests, so a test that loads it runs in CI as it
// does on a PC, against the same pinned file the release ships (SHOWS-37). The downloads are
// the release's own (release/dependencies.mjs): checked by their sha256 and kept between runs.
// Only Windows: a download is a Windows part's when its release builds an -pc-windows-msvc
// target, and a Linux test has none.
import path from 'node:path';
import {selected} from '../release/selection.mjs';
import {dependencies} from '../release/dependencies.mjs';
import {pathKey} from './environment.mjs';

export async function testDownloadEnvironment(cfg, {platform = process.platform, env = process.env, download = dependencies} = {}) {
  if (platform !== 'win32') return {};
  const target = (cfg.release?.rustTargets || []).map(part => part.target).find(name => name.endsWith('-pc-windows-msvc'));
  if (!target) return {};
  const files = (cfg.release?.dependencies || []).filter(item => selected(item, 'rust', cfg, target));
  if (!files.length) return {};
  const saved = env.RELEASE_TARGET;
  env.RELEASE_TARGET = target;
  try {
    await download('rust');
  } finally {
    if (saved === undefined) delete env.RELEASE_TARGET; else env.RELEASE_TARGET = saved;
  }
  const folders = [...new Set(files.map(item => path.resolve(path.dirname(item.destination))))];
  console.log(`tests on ${target} get the release's downloads on PATH: ${files.map(item => item.destination).join(', ')}`);
  const key = pathKey(env, platform);
  return {[key]: [...folders, env[key]].filter(Boolean).join(';')};
}
