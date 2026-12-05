// A secret a CI job reads from OpenBao (bao.home.romaine.life) as one of nelsong6/openbao's
// auth/forgejo roles: the job signs in with its own Forgejo identity (enable-openid-connect,
// audience openbao), so nothing stores a credential, and the five-minute token is given back
// once the secret is read. Every secret comes from a secret service, OpenBao preferred, never
// an Actions secret (kb secrets-from-secret-service).
import {jobToken} from './forgejo-token.mjs';

export const bao = 'https://bao.home.romaine.life';

export async function call(url, {method = 'GET', token, body, what}) {
  const response = await fetch(url, {method, headers: {...(token ? {'X-Vault-Token': token} : {}), ...(body ? {'Content-Type': 'application/json'} : {})},
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000)});
  if (!response.ok) throw new Error(`OpenBao ${what}: HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

// The fields of secret/<secret> (a KV v2 path, read at secret/data/<secret>), signed in as role.
export async function readSecret(role, secret, {env = process.env} = {}) {
  const jwt = await jobToken('openbao', env);
  const login = await call(`${bao}/v1/auth/forgejo/login`, {method: 'POST', body: {role, jwt}, what: `sign-in as ${role}`});
  const token = login.auth.client_token;
  try {
    const read = await call(`${bao}/v1/secret/data/${secret}`, {token, what: `read of secret/${secret}`});
    return read.data.data;
  } finally {
    await call(`${bao}/v1/auth/token/revoke-self`, {method: 'POST', token, what: 'token revoke'}).catch(error => console.log(`${error.message}; it expires in five minutes`));
  }
}

// The at-terminal certificate a release and a pull request's package are signed with:
// {pfx (base64 of the .pfx), password}. The release suite reads it as release-signing;
// pipeline-templates' own fixture tests as pipeline-templates-signing (SIGNING_ROLE).
export const signingCertificate = ({env = process.env} = {}) => readSecret(env.SIGNING_ROLE || 'release-signing', 'home/at-terminal-signing', {env});
