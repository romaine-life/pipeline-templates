// A module's Linux programs for its joined cluster image's pod (config.mjs; release/ci.yml's
// module job): each rust-build-linux- target built as a release part's is (rust/build.mjs) and
// named for its platform (assets.mjs), into dist/programs, which the module's release publishes
// beside its source with SHA256SUMS (release.mjs sourceRelease). spotify-player's session pod
// stages its program from the release, so a new release reaches it between songs instead of
// restarting it (PIPT-18, ORD-23).
import fs from 'node:fs';
import path from 'node:path';
import {config} from '../config.mjs';
import {buildRust} from '../rust/build.mjs';
import {assetName} from './assets.mjs';

// dist's new files after a target's build, each moved to dist/programs under its platform name.
export function collectPrograms(target, before, dist = 'dist') {
  const out = path.join(dist, 'programs'), moved = [];
  fs.mkdirSync(out, {recursive: true});
  for (const entry of fs.readdirSync(dist, {withFileTypes: true})) {
    if (before.has(entry.name) || !entry.isFile()) continue;
    const name = assetName(entry.name, {kind: 'rust', target});
    if (!name) throw new Error(`${entry.name}: not a ${target} program`);
    fs.renameSync(path.join(dist, entry.name), path.join(out, name));
    moved.push(name);
  }
  if (!moved.length) throw new Error(`the ${target} build left no program`);
  return moved;
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/release/programs.mjs')) {
  const parts = config().release?.rustTargets || [];
  if (!parts.length) throw new Error('no rust-build-linux- target to build');
  for (const part of parts) {
    fs.mkdirSync('dist', {recursive: true});
    const before = new Set(fs.readdirSync('dist'));
    Object.assign(process.env, {RELEASE_TARGET: part.target, RELEASE_FEATURES: (part.features || []).join(','), RELEASE_NO_DEFAULT: String(part.noDefaultFeatures ?? false)});
    await buildRust();
    console.log(`${part.target}: ${collectPrograms(part.target, before).join(', ')}`);
  }
}
