// An Android release's toolchain (release-android): a JDK, Gradle, and the Android SDK packages
// an app compiles against, the same for every repository, each pinned by its checksum and read
// through Artifact Keeper. The app's own build files say the rest (its compileSdk, plugins and
// libraries); a build naming an SDK package not listed here fails in Gradle, which names it.
// Each part is kept on the runner once checked (rule 3).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {kept, run} from '../lib.mjs';

const keeper = 'https://artifacts.home.romaine.life/general';
// Each part: its folder under the kept android/ root, its download, and the download's checksum.
// The SDK packages' are SHA-1, as Google's package list (repository2-3.xml) gives them.
export const parts = {
  jdk: ['jdk-21.0.13.1+2', `${keeper}/github/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz`,
    'sha256', 'bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e'],
  gradle: ['gradle-8.14.3', `${keeper}/gradle-dist/gradle-8.14.3-bin.zip`,
    'sha256', 'bd71102213493060956ec229d946beee57158dbd89d0e62b91bca0fa2c5f3531'],
  platform: ['sdk/platforms/android-36', `${keeper}/android-dl/platform-36_r02.zip`,
    'sha1', '2c1a80dd4d9f7d0e6dd336ec603d9b5c55a6f576'],
  buildTools: ['sdk/build-tools/35.0.0', `${keeper}/android-dl/build-tools_r35_linux.zip`,
    'sha1', '2cfaa0bbb2336e9ec18ed3ecea84fa2e2af607bc'],
};

// One part, unpacked into its folder unless it is there. Each archive holds one top-level
// folder, which becomes the part's folder.
async function install(root, [folder, url, algorithm, sum]) {
  const dest = path.join(root, folder);
  if (fs.existsSync(dest)) return dest;
  const response = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(600000)});
  if (!response.ok) throw new Error(`${path.basename(url)}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const got = crypto.createHash(algorithm).update(bytes).digest('hex');
  if (got !== sum) throw new Error(`${path.basename(url)}: its ${algorithm} is ${got}, not the pinned ${sum}`);
  fs.mkdirSync(path.dirname(dest), {recursive: true});
  const temp = fs.mkdtempSync(path.join(path.dirname(dest), '.install-'));
  try {
    const archive = path.join(temp, path.basename(url)), unpacked = path.join(temp, 'unpacked');
    fs.writeFileSync(archive, bytes);
    fs.mkdirSync(unpacked);
    if (url.endsWith('.zip')) run('unzip', ['-q', archive, '-d', unpacked]);
    else run('tar', ['-xzf', archive, '-C', unpacked]);
    const top = fs.readdirSync(unpacked);
    if (top.length !== 1) throw new Error(`${path.basename(url)} holds ${top.length} top-level entries, not one folder`);
    // Another job on the runner may have installed it meanwhile.
    try { fs.renameSync(path.join(unpacked, top[0]), dest); }
    catch (error) { if (!fs.existsSync(dest)) throw error; }
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
  return dest;
}

// Gradle on that toolchain: four workers, no daemon left on the runner, Kotlin compiling inside
// the build's own process rather than in a daemon of its own, and the dependency cache kept on
// the runner.
export async function gradle(tasks, env = {}) {
  const toolchain = await androidToolchain();
  run(toolchain.gradle, ['--no-daemon', '--max-workers=4', '--stacktrace', '-Pkotlin.compiler.execution.strategy=in-process', ...tasks],
    {env: {...toolchain.env, GRADLE_USER_HOME: kept('gradle'), ...env}});
}

// The toolchain's paths and the environment a Gradle build or apksigner runs with. Signing
// needs only the JDK and build tools.
export async function androidToolchain({only = Object.keys(parts)} = {}) {
  const root = kept('android'), dirs = {};
  for (const name of only) dirs[name] = await install(root, parts[name]);
  const sdk = path.join(root, 'sdk');
  const env = {JAVA_HOME: dirs.jdk, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk,
    PATH: [path.join(dirs.jdk, 'bin'), ...(dirs.gradle ? [path.join(dirs.gradle, 'bin')] : []), process.env.PATH].join(path.delimiter)};
  return {env, gradle: dirs.gradle && path.join(dirs.gradle, 'bin', 'gradle'), apksigner: dirs.buildTools && path.join(dirs.buildTools, 'apksigner')};
}
