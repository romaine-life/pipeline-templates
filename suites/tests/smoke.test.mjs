import test from 'node:test';
import assert from 'node:assert/strict';
import {aliases, cachedImage, expand, find, holder, nonRoot, parseManifests, planPod, secretData} from '../cluster-service/smoke.mjs';
import {checkVariants} from '../fingerprints.mjs';
import {layout} from '../layout.mjs';
import {relevant} from '../input-patterns.mjs';
import {smokeHelperImage} from '../conventions.mjs';

const state = () => ({id: `ci-smoke-${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`, network: 'net', root: '/tmp/run', secrets: {}, used: {}, pods: {}});
const image = name => `${name}@sha256:${'a'.repeat(64)}`;
const flag = (args, name) => args.flatMap((arg, i) => arg === name ? [args[i + 1]] : []);

// ntfy's shape: an ExternalSecret's template as its environment, a ConfigMap file by subPath, a
// claim split by subPath, a read-only root and an HTTP readiness probe on a named port.
const ntfy = parseManifests(`
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata: {name: credentials}
spec:
  target:
    name: credentials
    template:
      data:
        NTFY_AUTH_TOKENS: "home:{{ .token }}:at-home"
  data:
    - secretKey: token
      remoteRef: {key: home/ntfy, property: token}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: config-abc}
data:
  server.yml: "base-url: x\\n"
---
apiVersion: v1
kind: Service
metadata: {name: ntfy, namespace: ntfy}
spec:
  selector: {app: ntfy}
  ports: [{port: 80, targetPort: http}]
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: ntfy}
spec:
  template:
    metadata: {labels: {app: ntfy}}
    spec:
      securityContext: {runAsNonRoot: true, runAsUser: 65534, runAsGroup: 65534, fsGroup: 65534, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: ntfy
          image: ${image('binwiederhier/ntfy:v2')}
          args: [serve]
          env: [{name: TZ, value: America/Los_Angeles}, {name: GREETING, value: "in $(TZ)"}]
          envFrom: [{secretRef: {name: credentials}}]
          ports: [{name: http, containerPort: 8080}]
          readinessProbe: {httpGet: {path: /v1/health, port: http}, periodSeconds: 10}
          securityContext: {readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: {drop: [ALL]}}
          resources: {limits: {memory: 1Gi}}
          volumeMounts:
            - {name: config, mountPath: /etc/ntfy/server.yml, subPath: server.yml, readOnly: true}
            - {name: data, mountPath: /var/cache/ntfy, subPath: cache}
            - {name: tmp, mountPath: /tmp}
      volumes:
        - {name: config, configMap: {name: config-abc}}
        - {name: data, persistentVolumeClaim: {claimName: data}}
        - {name: tmp, emptyDir: {sizeLimit: 1Gi}}
`);
const images = docs => Object.fromEntries(docs.flatMap(d => d.spec?.template?.spec ? [...(d.spec.template.spec.initContainers || []), ...d.spec.template.spec.containers] : []).map(c => [c.image, `cached/${c.image}`]));

test('a pod runs as the cluster runs it: its names, user, environment, mounts and probe', () => {
  const s = state(), doc = find(ntfy, 'Deployment/ntfy');
  s.secrets.credentials = {token: 'tk_test'};
  const pod = holder(ntfy, doc, s);
  assert.deepEqual(flag(pod.args, '--network-alias'), ['ntfy', 'ntfy.ntfy', 'ntfy.ntfy.svc', 'ntfy.ntfy.svc.cluster.local']);
  assert.deepEqual(pod.args.slice(-4), ['--entrypoint', 'sleep', smokeHelperImage, 'infinity']);
  const plan = planPod(ntfy, doc, s, {address: '10.0.0.2', images: images(ntfy)});
  const [step] = plan.steps, args = step.args;
  assert.deepEqual(flag(args, '--network'), [`container:${plan.pause}`]);
  assert.deepEqual(flag(args, '--user'), ['65534:65534']);
  assert.deepEqual(flag(args, '--group-add'), ['65534']);
  assert.ok(args.includes('--read-only'));
  assert.deepEqual(flag(args, '--security-opt'), ['no-new-privileges']);
  assert.deepEqual(flag(args, '--cap-drop'), ['ALL']);
  assert.deepEqual(flag(args, '-e'), ['NTFY_AUTH_TOKENS=home:tk_test:at-home', 'TZ=America/Los_Angeles', 'GREETING=in America/Los_Angeles']);
  assert.deepEqual(flag(args, '--mount'), [
    `type=bind,source=/tmp/run/pods/ntfy/config/server.yml,target=/etc/ntfy/server.yml,readonly`,
    `type=bind,source=/tmp/run/claims/data/cache,target=/var/cache/ntfy`,
    `type=bind,source=/tmp/run/pods/ntfy/tmp,target=/tmp`]);
  assert.deepEqual(args.slice(-2), [`cached/${image('binwiederhier/ntfy:v2')}`, 'serve']);
  assert.equal(s.used.credentials, true);
  // The HTTP probe runs beside it in the pod's network, so the image needs no client.
  assert.equal(flag(step.probe, '--health-cmd')[0], 'wget -q -O /dev/null -T 2 http://127.0.0.1:8080/v1/health');
  assert.equal(step.healthName, `${step.name}-probe`);
  // The claim is shared by the run, given to the fsGroup; the subPath made with the volume's mode.
  const script = plan.volumes.script.join('\n');
  assert.match(script, /chmod 0777 \/w\/claims\/data/);
  assert.match(script, /chgrp -R 65534 \/w\/claims\/data/);
  assert.match(script, /mkdir -p \/w\/claims\/data\/cache && chmod "\$\(stat -c %a \/w\/claims\/data\)"/);
  assert.match(script, /chmod 644 \/w\/pods\/ntfy\/config\/server.yml\nchgrp 65534 /);
  assert.deepEqual(plan.volumes.files.map(f => f.path), ['pods/ntfy/config/server.yml']);
  // A script's override may name the value it replaces.
  const overridden = planPod(ntfy, doc, s, {address: '10.0.0.2', images: images(ntfy), env: [{container: 'ntfy', name: 'TZ', value: '$(TZ),UTC'}]});
  assert.ok(flag(overridden.steps[0].args, '-e').includes('TZ=America/Los_Angeles,UTC'));
});

// torrent's shape: a seed init container, a sidecar gated by its exec startup probe, a device by
// hostPath, the pod's own DNS and an NFS share.
const torrent = parseManifests(`
apiVersion: apps/v1
kind: Deployment
metadata: {name: torrent}
spec:
  template:
    metadata: {labels: {app: torrent}}
    spec:
      imagePullSecrets: [{name: forgejo-registry}]
      dnsPolicy: None
      dnsConfig: {nameservers: [127.0.0.1]}
      initContainers:
        - name: seed
          image: ${image('ghcr.io/linuxserver/qbittorrent:5')}
          command: [/bin/sh, -c]
          args: [cp /seed/a /config/a]
          volumeMounts: [{name: data, mountPath: /config, subPath: config}]
        - name: gluetun
          image: ${image('forgejo.romaine.life/nelsong6/torrent:v1')}
          restartPolicy: Always
          securityContext: {capabilities: {add: [NET_ADMIN]}}
          startupProbe: {exec: {command: [/gluetun-entrypoint, healthcheck]}, periodSeconds: 5, failureThreshold: 60}
          volumeMounts: [{name: tun, mountPath: /dev/net/tun}]
      containers:
        - name: qbittorrent
          image: ${image('ghcr.io/linuxserver/qbittorrent:5')}
          volumeMounts: [{name: media, mountPath: /media}]
      volumes:
        - {name: data, persistentVolumeClaim: {claimName: torrent-data}}
        - {name: tun, hostPath: {path: /dev/net/tun, type: CharDevice}}
        - {name: media, nfs: {server: nas.home.romaine.life, path: /volume1/Files/Jellyfin}}
`);

test('init containers run in order, a sidecar gates by its startup probe, and a script picks the containers', () => {
  const s = state(), doc = find(torrent, 'Deployment/torrent');
  assert.deepEqual(flag(holder(torrent, doc, s).args, '--dns'), ['127.0.0.1']);
  const plan = planPod(torrent, doc, s, {images: images(torrent)});
  assert.deepEqual(plan.steps.map(step => [step.container, step.attached, step.sidecar]), [['seed', true, false], ['gluetun', false, true], ['qbittorrent', false, false]]);
  const [seed, gluetun, qbt] = plan.steps;
  assert.deepEqual(seed.args.slice(0, 2), ['run', '--rm']);
  assert.deepEqual(seed.args.slice(seed.args.indexOf('--entrypoint')), ['--entrypoint', '/bin/sh', `cached/${image('ghcr.io/linuxserver/qbittorrent:5')}`, '-c', 'cp /seed/a /config/a']);
  assert.deepEqual(flag(gluetun.args, '--device'), ['/dev/net/tun:/dev/net/tun']);
  assert.deepEqual(flag(gluetun.args, '--cap-add'), ['NET_ADMIN']);
  assert.equal(flag(gluetun.args, '--health-cmd')[0], '/gluetun-entrypoint healthcheck');
  assert.equal(gluetun.healthName, gluetun.name);
  assert.equal(qbt.healthName, undefined);
  assert.deepEqual(flag(qbt.args, '--mount'), ['type=bind,source=/tmp/run/nfs/nas.home.romaine.life_volume1_Files_Jellyfin,target=/media']);
  const without = planPod(torrent, doc, s, {images: images(torrent), without: ['gluetun']});
  assert.deepEqual(without.steps.map(step => step.container), ['seed', 'qbittorrent']);
  assert.deepEqual(planPod(torrent, doc, s, {images: images(torrent), only: ['gluetun'], instance: 'vpn'}).steps.map(step => step.name), [`${s.id}-torrent-vpn-gluetun`]);
  assert.deepEqual(flag(holder(torrent, doc, s, 'vpn').args, '--network-alias'), ['torrent-vpn']);
  assert.throws(() => planPod(torrent, doc, s, {images: images(torrent), only: ['nope']}), /has no container nope/);
  // An image the run can't name fails only the start of a container that runs it.
  const unnamed = {...images(torrent), [image('forgejo.romaine.life/nelsong6/torrent:v1')]: {error: 'no cache'}};
  assert.deepEqual(planPod(torrent, doc, s, {images: unnamed, without: ['gluetun']}).steps.length, 2);
  assert.throws(() => planPod(torrent, doc, s, {images: unnamed}), /container gluetun: no cache/);
});

test('a field with no Docker form fails, naming it', () => {
  const s = state(), with_ = (patch, kind = 'Deployment') => {
    const docs = structuredClone(torrent);
    patch(docs[0].spec.template.spec);
    return () => planPod(docs, docs[0], s, {images: images(docs)});
  };
  assert.throws(with_(spec => { spec.hostNetwork = true; }), /pod: hostNetwork has no Docker form/);
  assert.throws(with_(spec => { spec.volumes[1].hostPath = {path: '/var/lib'}; }), /hostPath \/var\/lib/);
  assert.throws(with_(spec => { spec.containers[0].volumeDevices = [{name: 'x', devicePath: '/dev/x'}]; }), /container qbittorrent: volumeDevices/);
  assert.throws(with_(spec => { spec.containers[0].readinessProbe = {grpc: {port: 1}}; }), /grpc has no Docker form/);
  assert.throws(with_(spec => { spec.containers[0].securityContext = {seLinuxOptions: {level: 's0'}}; }), /seLinuxOptions/);
  // A field left false asks for nothing.
  with_(spec => { spec.hostNetwork = false; })();
  // A privileged container stays in its host's cgroup namespace, as on the cluster.
  const docs = structuredClone(torrent);
  docs[0].spec.template.spec.containers[0].securityContext = {privileged: true};
  const qbt = planPod(docs, docs[0], s, {images: images(docs)}).steps[2].args;
  assert.ok(qbt.includes('--privileged') && flag(qbt, '--cgroupns')[0] === 'host');
});

test("Secrets: a rendered one, an ExternalSecret's made-up values, CloudNativePG's app Secret, and one a script sets", () => {
  const docs = parseManifests(`
kind: ExternalSecret
apiVersion: external-secrets.io/v1
metadata: {name: ak}
spec:
  data: [{secretKey: JWT_SECRET, remoteRef: {key: a}}, {secretKey: admin-password, remoteRef: {key: a}}]
---
kind: ExternalSecret
apiVersion: external-secrets.io/v1
metadata: {name: pull}
spec:
  dataFrom: [{sourceRef: {generatorRef: {kind: ClusterGenerator, name: g}}}]
---
kind: ExternalSecret
apiVersion: external-secrets.io/v1
metadata: {name: fancy}
spec:
  target: {template: {data: {x: "{{ .a | upper }}"}}}
---
kind: Secret
apiVersion: v1
metadata: {name: plain}
data: {k: ${Buffer.from('v').toString('base64')}}
---
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: {name: db}
spec: {bootstrap: {initdb: {database: registry, owner: keeper}}}
`);
  const s = state();
  let n = 0;
  const made = () => `made-${++n}`;
  assert.deepEqual(secretData(docs, s, 'ak', made), {JWT_SECRET: 'made-1', 'admin-password': 'made-2'});
  // The same value each time it is read.
  assert.equal(secretData(docs, s, 'ak', made)['admin-password'], 'made-2');
  assert.throws(() => secretData(docs, s, 'pull', made), /dataFrom/);
  assert.throws(() => secretData(docs, s, 'fancy', made), /\{\{ \.a \| upper \}\}/);
  assert.equal(String(secretData(docs, s, 'plain').k), 'v');
  const app = secretData(docs, s, 'db-app', made);
  assert.equal(app.uri, `postgresql://keeper:${app.password}@db-rw:5432/registry`);
  assert.equal(secretData(docs, s, 'openbao-seal'), null);
  s.secrets['openbao-seal'] = {'unseal.key': 'k'};
  assert.deepEqual(secretData(docs, s, 'openbao-seal'), {'unseal.key': 'k'});
});

test('images come through Artifact Keeper by digest, the repository’s own from its PR build', () => {
  const caches = {'docker.io': 'dockerhub', 'ghcr.io': 'ghcr'};
  assert.equal(cachedImage(image('binwiederhier/ntfy:v2'), caches), `artifacts.home.romaine.life/dockerhub/${image('binwiederhier/ntfy:v2')}`);
  assert.equal(cachedImage(image('alpine:3'), caches), `artifacts.home.romaine.life/dockerhub/${image('library/alpine:3')}`);
  assert.equal(cachedImage(image('ghcr.io/a/b:1'), caches), `artifacts.home.romaine.life/ghcr/${image('a/b:1')}`);
  assert.equal(cachedImage(image('forgejo.romaine.life/o/r:v1'), caches, {'forgejo.romaine.life/o/r': 'built:smoke'}), 'built:smoke');
  assert.throws(() => cachedImage('alpine:3', caches), /by digest/);
  assert.throws(() => cachedImage(image('quay.io/a/b:1'), caches), /no cache for quay.io/);
});

test('references, expansion and the kubelet’s non-root check', () => {
  const docs = parseManifests('kind: Job\nmetadata: {name: configure-0123456789}\n---\nkind: Job\nmetadata: {name: other}\n');
  assert.equal(find(docs, 'Job/configure-*').metadata.name, 'configure-0123456789');
  assert.throws(() => find(docs, 'Job/missing'), /renders 0 Jobs/);
  assert.throws(() => find(docs, 'job'), /<Kind>\/<name>/);
  assert.equal(expand('$(A)-$$(A)-$(B)', {A: 'x'}), 'x-$(A)-$(B)');
  nonRoot('1000', 'c');
  nonRoot('100:1000', 'c');
  for (const user of ['', '0', 'root', 'openbao']) assert.throws(() => nonRoot(user, 'c'), /runAsNonRoot/);
  // YAML 1.1, as Kubernetes reads it: a leading 0 is octal.
  assert.equal(parseManifests('mode: 0440')[0].mode, 0o440);
});

test("a Job's containers run to completion; a StatefulSet's pod is <name>-0 with its claim", () => {
  const docs = parseManifests(`
kind: StatefulSet
metadata: {name: openbao}
spec:
  serviceName: openbao
  template:
    metadata: {labels: {app: openbao}}
    spec:
      containers: [{name: openbao, image: ${image('quay.io/openbao/openbao:2')}, volumeMounts: [{name: data, mountPath: /openbao/data}]}]
  volumeClaimTemplates: [{metadata: {name: data}}]
---
kind: Job
metadata: {name: configure-1}
spec:
  template:
    spec:
      restartPolicy: Never
      containers: [{name: configure, image: ${image('curlimages/curl:8')}, readinessProbe: {exec: {command: [x]}}}]
`);
  const s = state(), set = docs[0], job = docs[1];
  assert.deepEqual(aliases(docs, {name: 'openbao-0', service: 'openbao', labels: {app: 'openbao'}}), ['openbao-0', 'openbao-0.openbao']);
  const pod = planPod(docs, set, s, {images: images(docs)});
  assert.equal(pod.key, 'openbao-0');
  assert.deepEqual(flag(pod.steps[0].args, '--mount'), ['type=bind,source=/tmp/run/claims/data-openbao-0,target=/openbao/data']);
  const [configure] = planPod(docs, job, s, {images: images(docs)}).steps;
  assert.equal(configure.complete, true);
  assert.equal(configure.attached, false);
  assert.equal(configure.healthName, undefined);
});

test('the smoke check reads k8s/, ci/smoke/ and its images, and runs only with scripts', () => {
  const files = ['k8s/kustomization.yaml', 'ci/smoke/10-health', 'ci/smoke/lib/helper.sh', 'k8s/image/Dockerfile'];
  const cfg = layout({suites: ['cluster-service'], cluster: {image: 'forgejo.romaine.life/o/r'}}, 'o/r', {files, read: () => 'FROM scratch\n'});
  assert.deepEqual(cfg.cluster.smokeScripts, ['ci/smoke/10-health']);
  assert.deepEqual(checkVariants('cluster-service', cfg).map(c => c.key), ['cluster-service.manifests/ubuntu-latest', 'cluster-service.image/ubuntu-latest', 'cluster-service.smoke/ubuntu-latest']);
  const bare = layout({suites: ['cluster-service'], cluster: {build: false, smoke: false}}, 'o/r', {files: ['k8s/kustomization.yaml'], read: () => null});
  assert.deepEqual(checkVariants('cluster-service', bare).map(c => c.key), ['cluster-service.manifests/ubuntu-latest']);
  for (const file of ['k8s/deployment.yaml', 'ci/smoke/10-health']) assert.ok(relevant([file], 'cluster-service.smoke'), file);
  assert.equal(relevant(['ci/smoke/10-health'], 'cluster-service.image'), false);
});

// start and stop against a fake Docker: the order the kubelet would start things in, the wait on
// health events, a container that dies failing the start, and everything removed after.
test('start lays out, starts in order and waits on health; stop removes what the run made', async () => {
  const {io, start, stop, secret} = await import('../cluster-service/smoke.mjs');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-')), old = {...io}, saved = process.env.SMOKE_STATE;
  const base = state(), s = {...base, root: `/tmp/${base.id}`, work: dir, rendered: path.join(dir, 'rendered.json'), images: images(ntfy), built: [], pulled: []};
  fs.writeFileSync(s.rendered, JSON.stringify(ntfy));
  process.env.SMOKE_STATE = path.join(dir, 'state.json');
  fs.writeFileSync(process.env.SMOKE_STATE, JSON.stringify(s));
  const calls = [], running = new Set();
  let observe, dies;
  io.spawn = (args, options) => {
    calls.push(args);
    const ok = stdout => ({status: 0, stdout: options?.encoding ? stdout : Buffer.from(stdout), stderr: ''});
    if (args[0] === 'run' && args[1] === '-d') { running.add(args[args.indexOf('--name') + 1]); return ok('id\n'); }
    if (args[0] === 'inspect' && args[2].includes('IPAddress')) return ok('172.18.0.5\n');
    if (args[0] === 'inspect' && args[2] === '{{json .State}}') return ok(JSON.stringify({Running: running.has(args[3]), ExitCode: 0, Health: {Status: 'starting'}}));
    if (args[0] === 'ps') return ok([...running].join('\n'));
    if (args[0] === 'network' && args[1] === 'inspect') return ok('');
    return ok('');
  };
  io.subscribe = async (filters, onEvent) => {
    assert.deepEqual(filters.event, ['health_status', 'die']);
    observe = onEvent;
    setImmediate(() => {
      for (const name of running) if (dies && name.endsWith('-ntfy')) onEvent({Action: 'die', Actor: {Attributes: {name, exitCode: '1'}}});
      for (const name of running) if (name.endsWith('-probe')) onEvent({Action: 'health_status: healthy', Actor: {Attributes: {name}}});
    });
    return {close() {}};
  };
  try {
    secret(['credentials', 'token', 'tk_test']);
    await start(['Deployment/ntfy']);
    const order = calls.filter(a => ['run', 'create', 'cp', 'start'].includes(a[0])).map(a => a[0] === 'run' ? `run ${a[a.indexOf('--name') + 1].slice(s.id.length + 1)}` : a[0]);
    assert.deepEqual(order, ['run ntfy', 'create', 'cp', 'start', 'run ntfy-ntfy', 'run ntfy-ntfy-probe']);
    const layout = calls.find(a => a[0] === 'create');
    assert.deepEqual(layout.slice(layout.indexOf('-v'), layout.indexOf('-v') + 2), ['-v', '/tmp:/host-tmp']);
    assert.ok(layout.at(-1).startsWith(`mkdir -p /host-tmp/${s.id}\nln -sfn /host-tmp/${s.id} /w\n`));
    const after = JSON.parse(fs.readFileSync(process.env.SMOKE_STATE, 'utf8'));
    assert.equal(after.pods.ntfy.address, '172.18.0.5');
    assert.deepEqual(after.pulled, [images(ntfy)[ntfy[3].spec.template.spec.containers[0].image]]);
    assert.throws(() => secret(['credentials', 'token', 'other']), /already in a started pod/);
    await assert.rejects(start(['Deployment/ntfy']), /already started/);
    dies = true;
    await assert.rejects(start(['Deployment/ntfy', '--instance', 'two']), /ntfy-two-ntfy exited \(1\)/);
    stop();
    const removed = calls.filter(a => a[0] === 'rm').map(a => a.at(-1));
    for (const name of running) assert.ok(removed.includes(name), name);
    assert.ok(calls.some(a => a[0] === 'run' && a.includes('rm') && a.at(-1) === `/host-tmp/${s.id}`));
    assert.equal(fs.existsSync(process.env.SMOKE_STATE), false);
  } finally {
    Object.assign(io, old);
    if (saved === undefined) delete process.env.SMOKE_STATE; else process.env.SMOKE_STATE = saved;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test("a smoke script's `# reads:` lines are its check's inputs too", async () => {
  const {smokeReads} = await import('../layout.mjs');
  const {found} = await import('../fingerprints.mjs');
  const scripts = {'ci/smoke/store': '#!/bin/bash\n# reads: tofu/** tests/agent-policies.json\necho\n'};
  const read = file => scripts[file] ?? null;
  assert.deepEqual(smokeReads(['ci/smoke/store'], read), ['tests/agent-policies.json', 'tofu/**']);
  const patterns = await found('cluster-service.smoke', {cluster: {smokeScripts: ['ci/smoke/store'], build: false}}, read);
  assert.ok(relevant(['tofu/store/main.tf'], 'cluster-service.smoke', patterns));
  assert.equal(relevant(['bootstrap.sh'], 'cluster-service.smoke', patterns), false);
  assert.throws(() => smokeReads(['x'], () => '# reads: ../other'), /repository-relative/);
});
