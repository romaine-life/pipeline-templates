// Signs an Android release's APK (release-android) in the merge's finalize job, with the app's
// key from OpenBao: nelsong6/openbao's role <app>-release admits only this repository's release
// suite on its default branch, pushed or dispatched, and reads secret/ci/<app>/apk-signing
// alone for five minutes. The job signs in with its own Forgejo identity, so nothing stores a
// credential, and the key is on the runner only while it signs. The signed APK must carry the
// certificate the repository pins (app.mjs), or the release fails.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {capture, run} from '../lib.mjs';
import {currentRepository} from '../config.mjs';
import {jobToken} from '../forgejo-token.mjs';
import {androidToolchain} from './toolchain.mjs';
import {apkName, certificatePin, normalizeCertificate} from './app.mjs';

const bao = 'https://bao.home.romaine.life';

async function call(url, {method = 'GET', token, body, what}) {
  const response = await fetch(url, {method, headers: {...(token ? {'X-Vault-Token': token} : {}), ...(body ? {'Content-Type': 'application/json'} : {})},
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw new Error(`OpenBao ${what}: HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

// The app's signing key: {keystore (the PKCS12 file's bytes), store_password, key_password,
// key_alias, cert_sha256}, read with an OpenBao token given back at once.
export async function signingKey(app, {env = process.env} = {}) {
  const jwt = await jobToken('openbao', env);
  const login = await call(`${bao}/v1/auth/forgejo/login`, {method: 'POST', body: {role: `${app}-release`, jwt}, what: `sign-in as ${app}-release`});
  const token = login.auth.client_token;
  try {
    const secret = await call(`${bao}/v1/secret/data/ci/${app}/apk-signing`, {token, what: `read of secret/ci/${app}/apk-signing`});
    return secret.data.data;
  } finally {
    await call(`${bao}/v1/auth/token/revoke-self`, {method: 'POST', token, what: 'token revoke'}).catch(error => console.log(`${error.message}; it expires in five minutes`));
  }
}

// The SHA-256 of each certificate apksigner verifies the APK carries.
export const signerCertificates = text => [...text.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]+)$/gm)].map(match => match[1]);

export async function signApk({file = path.join('dist', apkName()), app = currentRepository().split('/').pop(), read = signingKey} = {}) {
  const pin = certificatePin();
  if (!fs.existsSync(file)) throw new Error(`${file} isn't in the release: the Android build leaves it there`);
  const key = await read(app);
  if (normalizeCertificate(key.cert_sha256) !== pin) throw new Error(`secret/ci/${app}/apk-signing names certificate ${key.cert_sha256}, not the one the repository pins (${pin})`);
  const {env, apksigner} = await androidToolchain({only: ['jdk', 'buildTools']});
  const temp = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'apk-signing-'));
  try {
    const store = path.join(temp, 'release.p12'), storePass = path.join(temp, 'store-password'), keyPass = path.join(temp, 'key-password'), signed = path.join(temp, 'signed.apk');
    fs.writeFileSync(store, Buffer.from(key.keystore, 'base64'), {mode: 0o600});
    fs.writeFileSync(storePass, `${key.store_password}\n`, {mode: 0o600});
    fs.writeFileSync(keyPass, `${key.key_password}\n`, {mode: 0o600});
    // As Gradle signs: the schemes the app's minSdk needs, no v4 file beside it, and the
    // alignment the build gave the APK kept.
    run(apksigner, ['sign', '--ks', store, '--ks-type', 'PKCS12', '--ks-key-alias', key.key_alias, '--ks-pass', `file:${storePass}`, '--key-pass', `file:${keyPass}`,
      '--alignment-preserved', 'true', '--v4-signing-enabled', 'false', '--out', signed, file], {env});
    const certificates = signerCertificates(capture(apksigner, ['verify', '--print-certs', signed], {env}));
    if (certificates.length !== 1 || certificates[0] !== pin) throw new Error(`the signed APK carries ${certificates.join(', ') || 'no certificate'}, not the pinned ${pin}`);
    fs.copyFileSync(signed, file);
    console.log(`${file}: signed with ${app}'s release key, certificate ${pin}`);
  } finally { fs.rmSync(temp, {recursive: true, force: true}); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await signApk();
