// The tools a repository's Linux tests need beyond the runner's image, as its test-tool- topics
// select them (topics.mjs) and conventions.mjs defines them: prebuilt packages, each downloaded
// through Artifact Keeper, checked by its sha256 and unpacked into the runner's tool cache, where
// it is kept for every later job (PIPT-137). Nothing is built and nothing is installed into the
// system; apt isn't run. It returns the environment that points the tests at them. Windows
// runners get none: each tool is a Linux test's.
import path from 'node:path';
import {run, cacheRoot} from '../lib.mjs';
import {testToolDefs} from '../conventions.mjs';

const cache = 'https://artifacts.home.romaine.life';

// One prebuilt package into DIR, once: kept when DIR/.ok is there. The .deb from Artifact Keeper,
// checked by its sha256, is unpacked with dpkg-deb into a folder of this job's own, which then
// takes DIR's place, so jobs sharing the tool cache never see a half-unpacked package (one that
// lost the race can't rename onto the full DIR, and drops its own). Then its program is asked its version, so the
// log says what ran.
const unpack = String.raw`
if [ ! -e "$DIR/.ok" ]; then
  mkdir -p "$(dirname "$DIR")"
  own="$DIR.$$"
  rm -rf "$own" "$own.deb"
  mkdir -p "$own"
  curl -fsSL -o "$own.deb" "$URL"
  echo "$SHA256  $own.deb" | sha256sum -c -
  dpkg-deb -x "$own.deb" "$own"
  rm -f "$own.deb"
  touch "$own/.ok"
  mv -T "$own" "$DIR" 2>/dev/null || true
  rm -rf "$own"
  [ -e "$DIR/.ok" ]
  echo "unpacked into $DIR"
else
  echo "kept in $DIR"
fi
"$DIR/$PROGRAM" --version 2>&1 | head -n 1 || true
`;

// Where a tool's package is kept: by name, version and its sha256's first 12, so a new pin is a
// new folder.
export const toolDir = (name, tool, root = cacheRoot()) => path.posix.join(root.split(path.sep).join('/'), 'test-tools', `${name}-${tool.version}-${tool.sha256.slice(0, 12)}`);

// The environment for names (each tool once, whichever members asked for it): `env` tools set
// their variable; `path` tools put their program's folder before base's PATH.
export function testToolEnvironment(names = [], platform = process.platform, run_ = run, base = process.env) {
  const env = {};
  names = [...new Set(names)];
  if (!names.length) return env;
  if (platform !== 'linux') {
    console.log(`test tools ${names.join(', ')}: set up for Linux tests only`);
    return env;
  }
  const dirs = [];
  for (const name of names) {
    const tool = testToolDefs[name];
    if (!tool) throw new Error(`test-tool-${name}: no such tool in conventions.mjs testToolDefs`);
    const dir = toolDir(name, tool);
    console.log(`test tool ${name} ${tool.version}:`);
    run_('bash', ['-euo', 'pipefail', '-c', unpack], {env: {DIR: dir, URL: `${cache}/${tool.deb}`, SHA256: tool.sha256, PROGRAM: tool.program}});
    const program = path.posix.join(dir, tool.program);
    if (tool.env) env[tool.env] = program;
    if (tool.path) dirs.push(path.posix.dirname(program));
  }
  if (dirs.length) env.PATH = [...dirs, base.PATH].filter(Boolean).join(':');
  return env;
}
