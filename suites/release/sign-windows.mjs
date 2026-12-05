// Signs dist's Windows files (sign-windows.ps1) with the at-terminal certificate OpenBao gives
// this job (../openbao.mjs, signed in as SIGNING_ROLE), for a build that signs outside the
// release suite: pipeline-templates' fixture tests and forgejo-runner's build.yml (SES-470).
import path from 'node:path';
import {run, suites} from '../lib.mjs';
import {signingCertificate} from '../openbao.mjs';

const key = await signingCertificate();
run('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(suites, 'release/sign-windows.ps1')],
  {env: {AT_TERMINAL_PFX: key.pfx, AT_TERMINAL_PFX_PASSWORD: key.password}});
