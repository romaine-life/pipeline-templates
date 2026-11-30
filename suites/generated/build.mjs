import fs from 'node:fs';
import path from 'node:path';
import {generate} from './generate.mjs';

// The release's generated part (release-generated): what the generate script left in its release/
// folder, into dist/ beside the release's downloads (release/build.mjs), each entry under its own
// name and a folder packed as one archive (release/assets.mjs).
const dir = generate();
if (!dir) throw new Error('the generated part builds where the generate script runs (layout.mjs, generator)');
const from = path.join(dir, 'release');
if (!fs.existsSync(from)) throw new Error('release-generated: the generate script wrote no release/ folder in GENERATED');
for (const entry of fs.readdirSync(from)) fs.cpSync(path.join(from, entry), path.join('dist', entry), {recursive: true, errorOnExist: true, force: false});
