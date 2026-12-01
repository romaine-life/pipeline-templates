// What an Android app's repository says about its release (release-android), read the same by
// its build (build.mjs) and its signing (sign.mjs).
import fs from 'node:fs';
import {currentRepository} from '../config.mjs';

// The release certificate's SHA-256, which every APK the app releases must carry: Android
// installs an update only over an app signed with the same key. The repository pins it in this
// file, so a signing key that changed in OpenBao fails the release instead of shipping an APK
// the phone won't take.
export const certificateFile = 'release/apk-certificate.sha256';
export const normalizeCertificate = value => String(value).trim().replaceAll(':', '').toLowerCase();
export function certificatePin(file = certificateFile) {
  if (!fs.existsSync(file)) throw new Error(`${file} is missing: an Android release pins its certificate's SHA-256 there (keytool -list prints it)`);
  const pin = normalizeCertificate(fs.readFileSync(file, 'utf8'));
  if (!/^[0-9a-f]{64}$/.test(pin)) throw new Error(`${file} holds no SHA-256 (64 hex digits, colons allowed)`);
  return pin;
}

// The app's version from the release tag: versionName without its v, and a versionCode that
// grows with every release, so each installs over the last (vMAJOR.MINOR.PATCH, a four-part
// tag's .0 aside).
export function appVersion(tag) {
  const match = String(tag || '').match(/^v(\d+)\.(\d+)\.(\d+)(?:\.0)?$/);
  if (!match) throw new Error(`an Android release's tag is vMAJOR.MINOR.PATCH, not ${tag || '(none)'}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (minor > 999 || patch > 999 || major > 2099) throw new Error(`${tag} doesn't fit a versionCode (MAJOR up to 2099, MINOR and PATCH up to 999)`);
  return {name: tag.slice(1), code: major * 1000000 + minor * 1000 + patch};
}

// The release's one APK, named for the repository.
export const apkName = (repository = currentRepository()) => `${repository.split('/').pop()}.apk`;
