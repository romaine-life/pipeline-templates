// An Android app's release part (release-android): its one APK, built by Gradle from the app's
// own build files and left unsigned. The release signs it once the merge has reserved its tag
// (sign.mjs), in the one job the app's key is readable from, so a pull request's build never
// holds it. The android suite runs the app's tests and lint (test.mjs).
import fs from 'node:fs';
import path from 'node:path';
import {capture} from '../lib.mjs';
import {gradle} from './toolchain.mjs';
import {apkName, appVersion, certificatePin} from './app.mjs';

certificatePin();
const version = appVersion(process.env.VERSION);
// The build sets its versionName and versionCode from these (app/build.gradle.kts).
await gradle(['assembleRelease'], {APP_VERSION: version.name, APP_VERSION_CODE: String(version.code)});

// Each Gradle project's release APKs: every folder holding a build file.
const projects = [...new Set(capture('git', ['ls-files', '-z']).split('\0').filter(file => /(^|\/)build\.gradle(\.kts)?$/.test(file)).map(file => path.posix.dirname(file)))];
const apks = projects.flatMap(dir => {
  const out = path.join(dir, 'build', 'outputs', 'apk', 'release');
  return fs.existsSync(out) ? fs.readdirSync(out).filter(name => name.endsWith('.apk')).map(name => path.join(out, name)) : [];
});
if (apks.length !== 1) throw new Error(`an Android release ships one APK; assembleRelease left ${apks.length}${apks.length ? `: ${apks.join(', ')}` : ''}`);
if (!apks[0].endsWith('-unsigned.apk')) throw new Error(`${apks[0]} is signed by the app's own build: the release signs it (drop the release build type's signingConfig)`);
fs.copyFileSync(apks[0], path.join('dist', apkName()));
console.log(`${apkName()}: ${apks[0]}, version ${version.name} (${version.code}), unsigned`);
