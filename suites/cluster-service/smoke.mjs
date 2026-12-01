// The cluster-service suite's smoke test (PIPT-86): the service started as the home cluster runs
// it, and the repository's ci/smoke/ scripts run against it in name order. k8s/ is rendered as
// check-manifests renders it; each pod a script starts (`smoke start <Kind>/<name>`) runs as
// Docker containers on a network of the run's own, translated from the rendered pod spec: a
// network holder in the pod's place, named for the pod and the Services that select it, its init
// containers and sidecars in order, then its containers, ready when its probes pass by Docker's
// health events. A pod-spec field with no Docker form fails, naming it, rather than run something
// the cluster wouldn't.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import YAML from 'yaml';
import {run} from '../lib.mjs';
import {config} from '../config.mjs';
import {serviceImages, smokeHelperImage} from '../conventions.mjs';
import {clusterImages} from '../layout.mjs';
import {dockerEvents} from '../docker-events.mjs';
import {tool} from '../tools.mjs';
import {argoPlan, renderArgs, renderTo} from './manifests.mjs';
import {buildImage} from './image.mjs';

export const ownerLabel = 'life.romaine.ci.smoke';
const podLabel = 'life.romaine.ci.smoke.pod';
const statePath = () => path.resolve(process.env.SMOKE_STATE || '.ci-smoke.json');
function readState() {
  const state = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  if (!/^ci-smoke-[0-9a-f-]{36}$/.test(state.id)) throw new Error('invalid smoke state id');
  return state;
}
const writeState = state => fs.writeFileSync(statePath(), JSON.stringify(state));
const lines = text => text.split(/\r?\n/).filter(Boolean);
// Every Docker call and the health events, through one object a test replaces.
export const io = {spawn: (args, options) => io.spawn(args, options), subscribe: (...args) => dockerEvents(...args)};
function docker(args, options = {}) {
  const result = io.spawn(args, {stdio: 'inherit', ...options});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`docker ${args[0]} exited ${result.status}`);
  return options.encoding ? String(result.stdout).trim() : undefined;
}
const dockerOut = args => docker(args, {stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8'});
// A Docker call that may fail (a network already gone), with its output.
const tryDocker = args => io.spawn(args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
const say = text => process.stderr.write(`${text}\n`);

// k8s/ as Argo CD applies it: the first render (a chart with its own values.yaml, the deployed
// form; the values-<case>.yaml renders are check-manifests' alone), or every app of an Argo CD
// app of apps. Parsed as YAML 1.1, as Kubernetes reads it (0440 is octal).
export const parseManifests = text => YAML.parseAllDocuments(text, {version: '1.1'}).map(d => d.toJS()).filter(d => d && typeof d === 'object');
export async function renderDocs(cfg, dir) {
  const [render] = cfg.cluster?.renders || [];
  if (!render) throw new Error('k8s/ holds no Chart.yaml, kustomization.yaml or Argo CD root-app.yaml to render');
  const files = [];
  if (render.kind === 'argocd') {
    const helm = await tool('helm');
    for (const app of argoPlan(render.path).renders) {
      const file = path.join(dir, `${app.name}.yaml`);
      renderTo(app.tool === 'helm' ? helm : await tool('kustomize'), app.tool === 'kustomize' ? [...app.args, '--helm-command', helm] : app.args, file);
      files.push(file);
    }
  } else {
    const file = path.join(dir, 'rendered.yaml');
    renderTo(await tool(render.kind), renderArgs(render), file);
    files.push(file);
  }
  return files.flatMap(file => parseManifests(fs.readFileSync(file, 'utf8')));
}

// ---- What a reference names ----

const workloads = ['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job', 'CronJob', 'Pod'];
// `<Kind>/<name>`, the name ending in * for the one whose name starts so (a Job named for its hash).
export function find(docs, ref) {
  const match = /^([A-Za-z]+)\/([a-z0-9][-a-z0-9.]*\*?)$/.exec(ref || '');
  if (!match) throw new Error(`name what to start as <Kind>/<name>, not ${ref}`);
  const [, kind, name] = match;
  const found = docs.filter(d => d.kind === kind && (name.endsWith('*') ? d.metadata?.name?.startsWith(name.slice(0, -1)) : d.metadata?.name === name));
  if (found.length !== 1) throw new Error(`k8s/ renders ${found.length} ${kind}s named ${name}${found.length ? `: ${found.map(d => d.metadata.name).join(', ')}` : ''}`);
  return found[0];
}
const isCluster = doc => doc.kind === 'Cluster' && /^postgresql\.cnpg\.io\//.test(doc.apiVersion || '');
// The pod a workload runs: its template, named as its first pod is (a StatefulSet's <name>-0, with
// each claim template's claim <template>-<name>-0).
export function podOf(doc) {
  const name = doc.metadata.name;
  if (!workloads.includes(doc.kind)) throw new Error(`${doc.kind}/${name} runs no pod: smoke starts a ${workloads.join(', ')} or CloudNativePG Cluster`);
  if (doc.kind === 'Pod') return {name, labels: doc.metadata.labels || {}, spec: doc.spec, job: false, claims: {}, namespace: doc.metadata.namespace};
  const template = doc.kind === 'CronJob' ? doc.spec.jobTemplate.spec.template : doc.spec.template;
  const set = doc.kind === 'StatefulSet';
  return {name: set ? `${name}-0` : name, labels: template.metadata?.labels || {}, spec: template.spec, job: ['Job', 'CronJob'].includes(doc.kind),
    claims: Object.fromEntries((set ? doc.spec.volumeClaimTemplates || [] : []).map(t => [t.metadata.name, `${t.metadata.name}-${name}-0`])),
    service: set ? doc.spec.serviceName : undefined, namespace: doc.metadata.namespace};
}
export const podKey = (doc, instance) => `${isCluster(doc) ? doc.metadata.name : podOf(doc).name}${instance ? `-${instance}` : ''}`;

// ---- Fields ----

const unmappable = (where, field) => new Error(`${where}: ${field} has no Docker form, so the smoke test can't run it as the cluster would`);
// Every field of an object is one this translates or one that only places the pod on the cluster;
// a field left false or empty asks for nothing.
function only(object, where, handled, ignored = []) {
  for (const [key, value] of Object.entries(object || {})) {
    if (handled.includes(key) || ignored.includes(key)) continue;
    if (value === false || value === null || (Array.isArray(value) && !value.length)) continue;
    throw unmappable(where, key);
  }
}
const podFields = ['containers', 'initContainers', 'volumes', 'securityContext', 'dnsPolicy', 'dnsConfig', 'hostAliases', 'hostname', 'subdomain', 'restartPolicy'];
// Where it runs, under which account, and how it is scheduled or stopped: the cluster's, not the pod's.
const podPlacement = ['serviceAccountName', 'serviceAccount', 'automountServiceAccountToken', 'nodeSelector', 'nodeName', 'affinity', 'tolerations',
  'topologySpreadConstraints', 'priorityClassName', 'priority', 'preemptionPolicy', 'terminationGracePeriodSeconds', 'imagePullSecrets',
  'schedulerName', 'enableServiceLinks', 'activeDeadlineSeconds', 'readinessGates', 'os', 'setHostnameAsFQDN'];
const containerFields = ['name', 'image', 'command', 'args', 'workingDir', 'env', 'envFrom', 'ports', 'volumeMounts', 'securityContext', 'readinessProbe', 'startupProbe', 'restartPolicy', 'lifecycle'];
// The kubelet's: resources it would enforce, restarts on a failed liveness probe, pulls.
const containerKubelet = ['livenessProbe', 'resources', 'imagePullPolicy', 'terminationMessagePath', 'terminationMessagePolicy', 'resizePolicy', 'stdin', 'stdinOnce', 'tty'];
const securityFields = ['runAsUser', 'runAsGroup', 'runAsNonRoot', 'seccompProfile', 'appArmorProfile'];

// Kubernetes' $(NAME) in a value, from the variables before it; $$ is a literal $.
export const expand = (text, vars) => String(text).replace(/\$\$|\$\(([A-Za-z_][\w.-]*)\)/g, (all, name) => all === '$$' ? '$' : Object.hasOwn(vars, name) ? vars[name] : all);
const shellQuote = word => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${String(word).replace(/'/g, `'\\''`)}'`;
const mountPath = (value, where) => {
  if (/[,"\n]/.test(value)) throw new Error(`${where}: ${value} can't be a Docker mount path`);
  return value;
};

// ---- Secrets and ConfigMaps ----

const random = () => crypto.randomBytes(24).toString('base64url');
export function configMapData(docs, name) {
  const doc = docs.find(d => d.kind === 'ConfigMap' && d.metadata?.name === name);
  return doc ? {...Object.fromEntries(Object.entries(doc.binaryData || {}).map(([k, v]) => [k, Buffer.from(v, 'base64')])), ...doc.data} : null;
}
// A Secret as a pod reads it: as rendered; made by an ExternalSecret, whose values the run makes up
// (or a script set, `smoke secret`) and its template fills; a CloudNativePG Cluster's <name>-app,
// as the operator makes it; or one the render doesn't hold, which a script sets.
export function secretData(docs, state, name, makeUp = random) {
  const set = state.secrets[name] || {};
  const value = key => ((state.secrets[name] ??= {})[key] ??= makeUp());
  const rendered = docs.find(d => d.kind === 'Secret' && d.metadata?.name === name);
  if (rendered) return {...Object.fromEntries(Object.entries(rendered.data || {}).map(([k, v]) => [k, Buffer.from(v, 'base64')])), ...rendered.stringData, ...set};
  const external = docs.find(d => d.kind === 'ExternalSecret' && (d.spec?.target?.name ?? d.metadata?.name) === name);
  if (external) {
    const where = `ExternalSecret/${external.metadata.name}`, template = external.spec.target?.template;
    only(template, `${where} spec.target.template`, ['data', 'type', 'mergePolicy', 'engineVersion', 'metadata']);
    const keys = (external.spec.data || []).map(item => item.secretKey), data = {};
    if (!template?.data || template.mergePolicy === 'Merge') {
      if (external.spec.dataFrom?.length) throw new Error(`${where} takes its keys from dataFrom, which the smoke test can't know: give it a template`);
      for (const key of keys) data[key] = value(key);
    }
    for (const [key, text] of Object.entries(template?.data || {})) data[key] = String(text).replace(/\{\{-?\s*(.*?)\s*-?\}\}/g, (all, expression) => {
      const variable = /^\.([A-Za-z_][\w-]*)$/.exec(expression);
      if (!variable) throw unmappable(`${where} template ${key}`, all);
      return value(variable[1]);
    });
    return data;
  }
  const cluster = docs.find(d => isCluster(d) && `${d.metadata.name}-app` === name);
  if (cluster) {
    const {owner = 'app', database = 'app'} = cluster.spec.bootstrap?.initdb || {}, host = `${cluster.metadata.name}-rw`, password = value('password');
    return {username: owner, user: owner, password, dbname: database, host, port: '5432',
      uri: `postgresql://${owner}:${encodeURIComponent(password)}@${host}:5432/${database}`,
      'jdbc-uri': `jdbc:postgresql://${host}:5432/${database}?password=${encodeURIComponent(password)}&user=${owner}`,
      pgpass: `${host}:5432:${database}:${owner}:${password}\n`};
  }
  return state.secrets[name] ? {...set} : null;
}
function source(kind, docs, state, name, where) {
  const data = kind === 'secret' ? secretData(docs, state, name) : configMapData(docs, name);
  if (data && kind === 'secret') state.used[name] = true;
  if (!data && kind === 'secret') return {missing: `${where}: Secret ${name} isn't rendered from k8s/: a smoke script sets its keys with \`smoke secret ${name} <key> <value>\` before it starts the pod`};
  if (!data) return {missing: `${where}: k8s/ renders no ConfigMap ${name}`};
  return {data};
}
const text = value => Buffer.isBuffer(value) ? value.toString('utf8') : String(value);

// A container's environment, in Kubernetes' order: envFrom, then env, each value able to name those
// before it; then the script's --env overrides, which may name the value they replace.
export function environment(container, pod, {docs, state, address, where, overrides = []}) {
  const vars = {};
  for (const from of container.envFrom || []) {
    only(from, `${where} envFrom`, ['configMapRef', 'secretRef', 'prefix']);
    const ref = from.configMapRef || from.secretRef, kind = from.secretRef ? 'secret' : 'configMap';
    const {data, missing} = source(kind, docs, state, ref.name, where);
    if (missing) { if (ref.optional) continue; throw new Error(missing); }
    for (const [key, value] of Object.entries(data)) vars[`${from.prefix || ''}${key}`] = text(value);
  }
  for (const item of container.env || []) {
    only(item, `${where} env ${item.name}`, ['name', 'value', 'valueFrom']);
    if (!item.valueFrom) { vars[item.name] = expand(item.value ?? '', vars); continue; }
    const from = item.valueFrom;
    only(from, `${where} env ${item.name}`, ['secretKeyRef', 'configMapKeyRef', 'fieldRef']);
    if (from.fieldRef) {
      const field = from.fieldRef.fieldPath, label = /^metadata\.labels\['([^']+)'\]$/.exec(field);
      const fields = {'metadata.name': pod.name, 'metadata.namespace': pod.namespace || 'default', 'status.podIP': address, 'status.podIPs': address,
        'spec.nodeName': 'smoke', 'spec.serviceAccountName': pod.spec.serviceAccountName || 'default', 'status.hostIP': address};
      if (label) vars[item.name] = pod.labels[label[1]] ?? '';
      else if (Object.hasOwn(fields, field)) vars[item.name] = fields[field];
      else throw unmappable(`${where} env ${item.name}`, `fieldRef ${field}`);
      continue;
    }
    const ref = from.secretKeyRef || from.configMapKeyRef, kind = from.secretKeyRef ? 'secret' : 'configMap';
    const {data, missing} = source(kind, docs, state, ref.name, where);
    if (missing || !Object.hasOwn(data, ref.key)) {
      if (ref.optional) continue;
      throw new Error(missing || `${where}: ${kind === 'secret' ? 'Secret' : 'ConfigMap'} ${ref.name} has no key ${ref.key}`);
    }
    vars[item.name] = text(data[ref.key]);
  }
  for (const {name, value} of overrides) vars[name] = expand(value, vars);
  return vars;
}

// ---- Probes ----

const port = (value, container, where) => {
  if (Number.isInteger(value)) return value;
  const found = (container.ports || []).find(p => p.name === value);
  if (!found) throw new Error(`${where}: no container port is named ${value}`);
  return found.containerPort;
};
// A probe as a Docker health check: an exec probe in the container itself, as the kubelet runs it;
// an HTTP or TCP probe from beside it in the pod's network, as the kubelet reaches it, so the
// image needs no client of its own. Healthy at its first pass; the start's deadline, not a count
// of failures, decides it never came.
export function health(probe, container, where) {
  only(probe, where, ['exec', 'httpGet', 'tcpSocket'], ['initialDelaySeconds', 'periodSeconds', 'timeoutSeconds', 'failureThreshold', 'successThreshold', 'terminationGracePeriodSeconds']);
  const seconds = Math.max(probe.timeoutSeconds || 1, 2);
  const timing = ['--health-interval', '1s', '--health-timeout', `${seconds + 3}s`, '--health-retries', '100000'];
  if (probe.exec) return {own: ['--health-cmd', probe.exec.command.map(shellQuote).join(' '), ...timing]};
  if (probe.httpGet) {
    const get = probe.httpGet;
    only(get, `${where} httpGet`, ['path', 'port', 'host', 'scheme', 'httpHeaders']);
    const https = get.scheme === 'HTTPS', host = get.host || '127.0.0.1';
    const url = `${https ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${port(get.port, container, where)}${get.path || '/'}`;
    const command = ['wget', '-q', '-O', '/dev/null', '-T', String(seconds), ...(https ? ['--no-check-certificate'] : []),
      ...(get.httpHeaders || []).flatMap(h => ['--header', `${h.name}: ${h.value}`]), url];
    return {beside: ['--health-cmd', command.map(shellQuote).join(' '), ...timing]};
  }
  if (probe.tcpSocket) {
    only(probe.tcpSocket, `${where} tcpSocket`, ['port', 'host']);
    return {beside: ['--health-cmd', ['nc', '-z', '-w', String(seconds), probe.tcpSocket.host || '127.0.0.1', String(port(probe.tcpSocket.port, container, where))].join(' '), ...timing]};
  }
  throw unmappable(where, 'its handler');
}

// ---- Security ----

export function security(pod, container, where) {
  const podContext = pod.spec.securityContext || {}, own = container.securityContext || {};
  only(podContext, `${where} pod securityContext`, [...securityFields, 'fsGroup', 'supplementalGroups', 'sysctls'], ['fsGroupChangePolicy']);
  only(own, `${where} securityContext`, [...securityFields, 'readOnlyRootFilesystem', 'allowPrivilegeEscalation', 'capabilities', 'privileged', 'procMount']);
  if (own.procMount && own.procMount !== 'Default') throw unmappable(`${where} securityContext`, 'procMount');
  const context = {...Object.fromEntries(securityFields.map(f => [f, podContext[f]])), ...Object.fromEntries(securityFields.filter(f => own[f] !== undefined).map(f => [f, own[f]]))};
  const args = [];
  if (context.runAsGroup !== undefined && context.runAsUser === undefined) throw new Error(`${where}: runAsGroup without runAsUser has no Docker form`);
  if (context.runAsUser !== undefined) args.push('--user', `${context.runAsUser}${context.runAsGroup !== undefined ? `:${context.runAsGroup}` : ''}`);
  for (const group of [podContext.fsGroup, ...(podContext.supplementalGroups || [])].filter(g => g !== undefined)) args.push('--group-add', String(group));
  if (own.readOnlyRootFilesystem) args.push('--read-only');
  if (own.privileged) {
    // A privileged container on the cluster stays in its host's cgroup namespace, where what it
    // starts (Docker-in-Docker's containers) sits under its own cgroup.
    args.push('--privileged', '--cgroupns', 'host');
  } else if (own.allowPrivilegeEscalation === false) args.push('--security-opt', 'no-new-privileges');
  for (const capability of own.capabilities?.drop || []) args.push('--cap-drop', capability);
  for (const capability of own.capabilities?.add || []) args.push('--cap-add', capability);
  for (const [name, option] of [['seccompProfile', 'seccomp'], ['appArmorProfile', 'apparmor']]) {
    const type = context[name]?.type;
    if (!type || type === 'RuntimeDefault') continue;
    if (type !== 'Unconfined') throw unmappable(`${where} securityContext`, `${name} ${type}`);
    args.push('--security-opt', `${option}=unconfined`);
  }
  // The kubelet refuses to start a container that may run as root with runAsNonRoot; the image's
  // own user is checked once it is pulled (nonRoot).
  if (context.runAsNonRoot && context.runAsUser === 0) throw new Error(`${where}: runAsNonRoot with runAsUser 0`);
  return {args, checkImageUser: Boolean(context.runAsNonRoot) && context.runAsUser === undefined};
}
// The kubelet's check of an image's user under runAsNonRoot with no runAsUser.
export function nonRoot(user, where) {
  const name = (user || '').split(':')[0];
  if (!/^\d+$/.test(name)) throw new Error(`${where}: runAsNonRoot, and the image's user ${name || 'root'} isn't a non-zero number the kubelet could verify`);
  if (name === '0') throw new Error(`${where}: runAsNonRoot, and the image runs as root`);
}

// ---- Volumes ----

// Each volume a container mounts, as a directory under the run's folder on the Docker host,
// laid out by the helper as the kubelet lays it out: an emptyDir, a claim and an NFS share empty,
// writable by everyone (as an emptyDir and the cluster's local-path claims are) and given to the
// pod's fsGroup; a ConfigMap's or Secret's keys as files with their modes; a subPath created in
// the volume with its mode. A claim is one folder for the run, so every pod that names it shares it.
export function volumes(pod, key, containers, {docs, state, where}) {
  const declared = Object.fromEntries((pod.spec.volumes || []).map(v => [v.name, v]));
  for (const [name, claim] of Object.entries(pod.claims)) declared[name] ??= {name, persistentVolumeClaim: {claimName: claim}};
  const fsGroup = pod.spec.securityContext?.fsGroup;
  const plan = {dirs: {}, files: [], script: [], devices: {}};
  const q = value => shellQuote(`/w/${value}`);
  for (const name of new Set(containers.flatMap(c => (c.volumeMounts || []).map(m => m.name)))) {
    const volume = declared[name];
    if (!volume) throw new Error(`${where}: a container mounts ${name}, which the pod doesn't declare`);
    const {name: _, ...kinds} = volume, [kind] = Object.keys(kinds), spec = kinds[kind] || {};
    const at = `${where} volume ${name}`;
    const writable = rel => {
      plan.dirs[name] = {rel, readOnly: kind === 'persistentVolumeClaim' && spec.readOnly === true || kind === 'nfs' && spec.readOnly === true};
      plan.script.push(`[ -d ${q(rel)} ] || { mkdir -p ${q(rel)} && chmod 0777 ${q(rel)}; }`);
      if (fsGroup !== undefined) plan.script.push(`chgrp -R ${fsGroup} ${q(rel)} && find ${q(rel)} -type d -exec chmod g+s {} +`);
    };
    const keyed = (rel, items, defaultMode = 0o644) => {
      plan.dirs[name] = {rel, readOnly: true, keyed: true};
      plan.script.push(`mkdir -p ${q(rel)}`);
      for (const item of items) {
        const mode = (item.mode ?? defaultMode) | (fsGroup !== undefined ? 0o440 : 0);
        plan.files.push({path: `${rel}/${item.path}`, content: item.content});
        plan.script.push(`chmod ${mode.toString(8)} ${q(`${rel}/${item.path}`)}`);
        if (fsGroup !== undefined) plan.script.push(`chgrp ${fsGroup} ${q(`${rel}/${item.path}`)}`);
      }
      plan.script.push(`find ${q(rel)} -type d -exec chmod 0755 {} +`);
    };
    const items = (sourceKind, ref, list, optional) => {
      const {data, missing} = source(sourceKind, docs, state, ref, at);
      if (missing) { if (optional) return []; throw new Error(missing); }
      if (!list) return Object.entries(data).map(([key, content]) => ({path: key, content}));
      return list.flatMap(item => {
        if (!Object.hasOwn(data, item.key)) { if (optional) return []; throw new Error(`${at}: ${ref} has no key ${item.key}`); }
        return [{path: item.path, mode: item.mode, content: data[item.key]}];
      });
    };
    if (kind === 'emptyDir' || kind === 'ephemeral') writable(`pods/${key}/${name}`);
    else if (kind === 'persistentVolumeClaim') writable(`claims/${spec.claimName}`);
    else if (kind === 'nfs') writable(`nfs/${`${spec.server}${spec.path}`.replace(/[^\w.-]+/g, '_')}`);
    else if (kind === 'configMap') keyed(`pods/${key}/${name}`, items('configMap', spec.name, spec.items, spec.optional), spec.defaultMode);
    else if (kind === 'secret') keyed(`pods/${key}/${name}`, items('secret', spec.secretName, spec.items, spec.optional), spec.defaultMode);
    else if (kind === 'projected') keyed(`pods/${key}/${name}`, (spec.sources || []).flatMap(s => {
      if (s.configMap) return items('configMap', s.configMap.name, s.configMap.items, s.configMap.optional);
      if (s.secret) return items('secret', s.secret.name, s.secret.items, s.secret.optional);
      throw unmappable(at, `projected ${Object.keys(s)[0]}`);
    }), spec.defaultMode);
    else if (kind === 'hostPath' && spec.type === 'CharDevice') plan.devices[name] = spec.path;
    else throw unmappable(at, kind === 'hostPath' ? `hostPath ${spec.path} (only a CharDevice, a device such as /dev/net/tun, maps)` : kind);
  }
  return plan;
}
// One container's mounts and devices from the pod's volume plan, a subPath created as the kubelet
// creates it, with its volume's mode.
function mounts(container, plan, root, where) {
  const args = [];
  for (const mount of container.volumeMounts || []) {
    only(mount, `${where} volumeMount ${mount.name}`, ['name', 'mountPath', 'subPath', 'readOnly'], [...(mount.mountPropagation === 'None' ? ['mountPropagation'] : []), 'recursiveReadOnly']);
    if (plan.devices[mount.name]) { args.push('--device', `${plan.devices[mount.name]}:${mount.mountPath}`); continue; }
    const dir = plan.dirs[mount.name];
    if (mount.subPath) {
      const sub = shellQuote(`/w/${dir.rel}/${mount.subPath}`), parent = shellQuote(`/w/${dir.rel}`);
      plan.script.push(dir.keyed
        ? `[ -e ${sub} ] || { echo ${shellQuote(`${where}: ${mount.name} has no ${mount.subPath}`)} >&2; exit 1; }`
        : `[ -e ${sub} ] || { mkdir -p ${sub} && chmod "$(stat -c %a ${parent})" ${sub}; }`);
    }
    const source = mountPath(`${root}/${dir.rel}${mount.subPath ? `/${mount.subPath}` : ''}`, where);
    args.push('--mount', `type=bind,source=${source},target=${mountPath(mount.mountPath, where)}${mount.readOnly || dir.readOnly ? ',readonly' : ''}`);
  }
  return args;
}

// ---- The pod ----

// Services whose selector picks the pod name it, as the cluster's DNS does; a StatefulSet's pod is
// also <pod>.<service>. Docker's names carry no port, so a client reaches the pod's own port.
export function aliases(docs, pod) {
  const names = [pod.name, ...(pod.service ? [`${pod.name}.${pod.service}`] : [])];
  for (const service of docs.filter(d => d.kind === 'Service' && Object.keys(d.spec?.selector || {}).length)) {
    if (!Object.entries(service.spec.selector).every(([k, v]) => pod.labels[k] === v)) continue;
    const name = service.metadata.name, namespace = service.metadata.namespace || pod.namespace;
    names.push(name, ...(namespace ? [`${name}.${namespace}`, `${name}.${namespace}.svc`, `${name}.${namespace}.svc.cluster.local`] : []));
  }
  return [...new Set(names)];
}

const labelsOf = (state, key) => ['--label', `${ownerLabel}=${state.id}`, '--label', `${podLabel}=${key}`];
// The pod's network holder, in the cluster's pause container's place: the pod's network, its names,
// DNS settings and host entries are its, and each container joins them.
export function holder(docs, doc, state, instance) {
  const pod = podOf(doc), where = `${doc.kind}/${doc.metadata.name}`, key = podKey(doc, instance);
  only(pod.spec, `${where} pod`, podFields, podPlacement);
  const dns = pod.spec.dnsConfig || {}, policy = pod.spec.dnsPolicy || 'ClusterFirst';
  if (!['ClusterFirst', 'Default', 'None', 'ClusterFirstWithHostNet'].includes(policy)) throw unmappable(`${where} pod`, `dnsPolicy ${policy}`);
  only(dns, `${where} dnsConfig`, ['nameservers', 'searches', 'options']);
  const sysctls = pod.spec.securityContext?.sysctls || [];
  const pause = `${state.id}-${key}`;
  return {key, pause, args: ['run', '-d', '--name', pause, ...labelsOf(state, key), '--network', state.network,
    ...(instance ? ['--network-alias', key] : aliases(docs, pod).flatMap(a => ['--network-alias', a])),
    '--hostname', pod.spec.hostname || pod.name.slice(0, 63),
    ...(dns.nameservers || []).flatMap(s => ['--dns', s]), ...(dns.searches || []).flatMap(s => ['--dns-search', s]),
    ...(dns.options || []).flatMap(o => ['--dns-option', o.value === undefined ? o.name : `${o.name}:${o.value}`]),
    ...(pod.spec.hostAliases || []).flatMap(h => h.hostnames.map(host => ['--add-host', `${host}:${h.ip}`]).flat()),
    ...sysctls.flatMap(s => ['--sysctl', `${s.name}=${s.value}`]),
    '--entrypoint', 'sleep', smokeHelperImage, 'infinity']};
}

// What `start` runs in a pod whose holder is up at `address`: the volume layout, and each
// container's arguments in the order the kubelet starts them. The images come from the run's
// map (manifest image to the one pulled or built).
export function planPod(docs, doc, state, {instance, only: chosen, without, env = [], address = '', images = {}} = {}) {
  const pod = podOf(doc), where = `${doc.kind}/${doc.metadata.name}`, {key, pause} = holder(docs, doc, state, instance);
  const all = [...(pod.spec.initContainers || []).map(c => ({c, init: true})), ...(pod.spec.containers || []).map(c => ({c, init: false}))];
  for (const name of [...(chosen || []), ...(without || []), ...env.map(e => e.container)]) {
    if (!all.some(({c}) => c.name === name)) throw new Error(`${where} has no container ${name}`);
  }
  const included = all.filter(({c}) => (!chosen || chosen.includes(c.name)) && !(without || []).includes(c.name));
  const name = container => `${state.id}-${key}-${container}`, labels = labelsOf(state, key);
  const plan = volumes(pod, key, included.map(({c}) => c), {docs, state, where});
  const steps = [];
  for (const {c, init} of included) {
    const at = `${where} container ${c.name}`;
    only(c, at, containerFields, containerKubelet);
    if (c.lifecycle?.postStart) throw unmappable(at, 'lifecycle.postStart');
    const sidecar = init && c.restartPolicy === 'Always';
    if (c.restartPolicy !== undefined && !sidecar) throw unmappable(at, `restartPolicy ${c.restartPolicy}`);
    const vars = environment(c, pod, {docs, state, address, where: at, overrides: env.filter(e => e.container === c.name)});
    const {args: secure, checkImageUser} = security(pod, c, at);
    // A sidecar gates the next container by its startup probe; a container is ready by its
    // readiness probe, else its startup probe; a run-to-completion container has none.
    const probe = sidecar ? c.startupProbe : init || pod.job ? undefined : c.readinessProbe || c.startupProbe;
    const check = probe ? health(probe, c, `${at} ${sidecar || !c.readinessProbe ? 'startupProbe' : 'readinessProbe'}`) : {};
    const command = (c.command || []).map(w => expand(w, vars)), args = (c.args || []).map(w => expand(w, vars));
    if (typeof images[c.image] !== 'string') throw new Error(`${at}: ${images[c.image]?.error || `the run has no image for ${c.image}`}`);
    // An init container runs attached, to completion, before the next; a Job's containers run to
    // completion beside each other; the rest keep running.
    const attached = init && !sidecar, complete = !init && pod.job;
    steps.push({container: c.name, name: name(c.name), image: images[c.image], checkImageUser, attached, complete, sidecar, at,
      args: ['run', ...(attached ? ['--rm'] : ['-d']), '--name', name(c.name), ...labels, '--network', `container:${pause}`,
        ...secure, ...Object.entries(vars).flatMap(([k, v]) => ['-e', `${k}=${v}`]), ...(c.workingDir ? ['-w', c.workingDir] : []),
        ...mounts(c, plan, state.root, at), ...(check.own || []),
        ...(command.length ? ['--entrypoint', command[0]] : []), images[c.image], ...command.slice(1), ...args],
      probe: check.beside && ['run', '-d', '--name', `${name(c.name)}-probe`, ...labels, '--network', `container:${pause}`, ...check.beside,
        '--entrypoint', 'sleep', smokeHelperImage, 'infinity'],
      healthName: check.own ? name(c.name) : check.beside ? `${name(c.name)}-probe` : undefined});
  }
  return {key, where, pod, pause, holder, volumes: plan, steps};
}

// ---- Images ----

// A manifest names an image as its registry publishes it; the run pulls it through Artifact
// Keeper, by the cache Artifact Keeper keeps for that registry (actions/cached-images, the same
// list), and runs the PR's own build of the repository's images.
const artifacts = 'artifacts.home.romaine.life';
export function splitImage(ref) {
  const [first, ...rest] = ref.split('/');
  if (rest.length && (first.includes('.') || first.includes(':') || first === 'localhost')) return [first, rest.join('/')];
  return ['docker.io', rest.length ? ref : `library/${ref}`];
}
export const repositoryOf = ref => ref.replace(/@sha256:[0-9a-f]{64}$/, '').replace(/:[\w.+-]+$/, '');
export function cachedImage(ref, caches, built = {}) {
  if (built[repositoryOf(ref)]) return built[repositoryOf(ref)];
  if (!/@sha256:[0-9a-f]{64}$/.test(ref)) throw new Error(`image ${ref}: name it by digest (<image>:<tag>@sha256:<digest>)`);
  const [registry, rest] = splitImage(ref);
  if ([artifacts, 'forgejo.romaine.life'].includes(registry)) return ref;
  if (!caches[registry]) throw new Error(`image ${ref}: Artifact Keeper has no cache for ${registry}; add one in artifact-keeper's k8s/caches.txt`);
  return `${artifacts}/${caches[registry]}/${rest}`;
}
async function caches() {
  const found = {};
  for (let page = 1; ; page++) {
    const response = await fetch(`https://${artifacts}/api/v1/repositories?per_page=100&page=${page}`, {signal: AbortSignal.timeout(30000)});
    if (!response.ok) throw new Error(`Artifact Keeper's repositories: HTTP ${response.status}`);
    const body = await response.json();
    for (const r of body.items) if (r.format === 'docker' && r.repo_type === 'remote' && r.upstream_url) {
      const host = new URL(r.upstream_url).hostname;
      found[host === 'registry-1.docker.io' ? 'docker.io' : host] = r.key;
    }
    if (page >= body.pagination.total_pages) return found;
  }
}
const podImages = docs => [...new Set(docs.filter(d => workloads.includes(d.kind)).flatMap(d => {
  const spec = podOf(d).spec || {};
  return [...(spec.initContainers || []), ...(spec.containers || [])].map(c => c.image).filter(Boolean);
}))];

// ---- Waiting ----

// Until each of `ready` reports healthy by Docker's health events, failing at once when any of
// `watched` exits, or at the deadline. The state is read after subscribing, so a result that came
// before is in the state and one after is an event.
async function healthy(state, ready, watched, deadline) {
  const pending = new Set(ready);
  if (!pending.size && !watched.length) return;
  const controller = new AbortController();
  let stream, timer;
  const done = new Promise((resolve, reject) => {
    const finish = error => { clearTimeout(timer); controller.abort(); stream?.close(); error ? reject(error) : resolve(); };
    timer = setTimeout(() => finish(new Error(`not ready within the start's deadline: ${[...pending].join(', ')}`)), Math.max(deadline - Date.now(), 0));
    io.subscribe({type: ['container'], label: [`${ownerLabel}=${state.id}`], event: ['health_status', 'die']}, event => {
      const name = event.Actor?.Attributes?.name;
      if (event.Action === 'die' && watched.includes(name)) return finish(new Error(`${name} exited (${event.Actor.Attributes.exitCode}) while the pod started`));
      if (event.Action === 'health_status: healthy' && pending.delete(name) && !pending.size) finish();
    }, finish, controller.signal).then(opened => {
      stream = opened;
      if (controller.signal.aborted) return opened.close();
      try {
        for (const name of new Set([...watched, ...pending])) {
          const current = JSON.parse(dockerOut(['inspect', '--format', '{{json .State}}', name]));
          if (!current.Running) return finish(new Error(`${name} exited (${current.ExitCode}) while the pod started`));
          if (current.Health?.Status === 'healthy') pending.delete(name);
        }
        if (!pending.size) finish();
      } catch (error) { finish(error); }
    }, finish);
  });
  return done;
}

// ---- Commands ----

function parseStart(argv) {
  const options = {env: [], timeout: 300};
  const [ref, ...rest] = argv;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i], value = () => { if (i + 1 >= rest.length) throw new Error(`${flag} needs a value`); return rest[++i]; };
    if (flag === '--instance') { options.instance = value(); if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(options.instance)) throw new Error('--instance is a DNS label'); }
    else if (flag === '--only') options.only = value().split(',');
    else if (flag === '--without') options.without = value().split(',');
    else if (flag === '--no-wait') options.noWait = true;
    else if (flag === '--timeout') { options.timeout = Number(value()); if (!(options.timeout > 0)) throw new Error('--timeout is seconds'); }
    else if (flag === '--env') {
      const match = /^([a-z0-9][-a-z0-9]*)\/([^=]+)=(.*)$/s.exec(value());
      if (!match) throw new Error('--env is <container>/<NAME>=<value>');
      options.env.push({container: match[1], name: match[2], value: match[3]});
    } else throw new Error(`smoke start: unknown option ${flag}`);
  }
  return {ref, options};
}
const docsOf = state => JSON.parse(fs.readFileSync(state.rendered, 'utf8'));
function pull(state, image) {
  if (state.built.includes(image) || state.pulled.includes(image)) return;
  docker(['pull', '--quiet', image], {stdio: ['ignore', 'ignore', 'inherit']});
  state.pulled.push(image);
}
// The helper lays out the volume folders under the run's folder on the Docker host: the files go in
// by `docker cp`, since the job's own folder isn't a path there, then its script sets them up.
function layOut(state, {files = [], script = []}, label) {
  if (!files.length && !script.length) return;
  const name = `${state.id}-layout-${crypto.randomBytes(4).toString('hex')}`, folder = `/host-tmp/${path.posix.basename(state.root)}`;
  // The host's /tmp, which exists, as the old hand-written smoke tests mounted it: the run's folder
  // in it is made by the copy or the script, and the script names it /w.
  dockerOut(['create', '--name', name, '--label', `${ownerLabel}=${state.id}`, '--network', 'none', '-v', `${path.posix.dirname(state.root)}:/host-tmp`,
    '--entrypoint', 'sh', smokeHelperImage, '-ec', [`mkdir -p ${folder}`, `ln -sfn ${folder} /w`, ...script].join('\n')]);
  const staging = fs.mkdtempSync(path.join(state.work, 'layout-'));
  try {
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(staging, file.path)), {recursive: true});
      fs.writeFileSync(path.join(staging, file.path), Buffer.isBuffer(file.content) ? file.content : String(file.content));
    }
    if (files.length) docker(['cp', `${staging}/.`, `${name}:${folder}/`], {stdio: ['ignore', 'ignore', 'inherit']});
    docker(['start', '-a', name]);
  } catch (error) { throw new Error(`laying out ${label}'s volumes failed: ${error.message}`); }
  finally { fs.rmSync(staging, {recursive: true, force: true}); tryDocker(['rm', '-f', name]); }
}

async function startCluster(state, doc, options) {
  const where = `Cluster/${doc.metadata.name}`, key = podKey(doc, options.instance), docs = docsOf(state);
  only(doc.spec, `${where} spec`, ['bootstrap', 'imageName', 'postgresql'], ['instances', 'storage', 'walStorage', 'resources', 'affinity', 'monitoring', 'description', 'primaryUpdateStrategy', 'primaryUpdateMethod', 'enableSuperuserAccess']);
  only(doc.spec.bootstrap, `${where} spec.bootstrap`, ['initdb']);
  only(doc.spec.bootstrap?.initdb, `${where} spec.bootstrap.initdb`, ['database', 'owner']);
  only(doc.spec.postgresql, `${where} spec.postgresql`, ['parameters']);
  // CloudNativePG's Postgres major is the one every repository's tests run (serviceImages.postgres).
  const major = image => /:(\d+)/.exec(image || '')?.[1];
  if (doc.spec.imageName && major(doc.spec.imageName) !== major(serviceImages.postgres)) {
    throw new Error(`${where} runs Postgres ${major(doc.spec.imageName)}, and the suites' Postgres (conventions.mjs serviceImages) is ${major(serviceImages.postgres)}: move them together`);
  }
  const data = secretData(docs, state, `${doc.metadata.name}-app`);
  state.used[`${doc.metadata.name}-app`] = true;
  const name = `${state.id}-${key}`;
  state.pods[key] = {ref: `${doc.kind}/${doc.metadata.name}`, pause: name, containers: {postgres: name}};
  writeState(state);
  pull(state, serviceImages.postgres);
  docker(['run', '-d', '--name', name, '--label', `${ownerLabel}=${state.id}`, '--label', `${podLabel}=${key}`, '--network', state.network,
    ...['', '-rw', '-ro', '-r'].flatMap(suffix => ['--network-alias', `${doc.metadata.name}${suffix}`]),
    '-e', `POSTGRES_USER=${data.username}`, '-e', `POSTGRES_PASSWORD=${data.password}`, '-e', `POSTGRES_DB=${data.dbname}`,
    '--health-cmd', `pg_isready -q -h 127.0.0.1 -U ${shellQuote(data.username)} -d ${shellQuote(data.dbname)}`, '--health-interval', '1s', '--health-timeout', '5s', '--health-retries', '100000',
    serviceImages.postgres, 'postgres', ...Object.entries(doc.spec.postgresql?.parameters || {}).flatMap(([k, v]) => ['-c', `${k}=${v}`])], {stdio: ['ignore', 'ignore', 'inherit']});
  state.pods[key].address = dockerOut(['inspect', '-f', `{{(index .NetworkSettings.Networks "${state.network}").IPAddress}}`, name]);
  writeState(state);
  if (!options.noWait) await healthy(state, [name], [name], Date.now() + options.timeout * 1000);
  say(`${where} started at ${state.pods[key].address}${options.noWait ? '' : ', ready'}`);
}

export async function start(argv) {
  const {ref, options} = parseStart(argv);
  const state = readState(), docs = docsOf(state), doc = find(docs, ref);
  if (state.pods[podKey(doc, options.instance)]) throw new Error(`${ref}${options.instance ? ` (${options.instance})` : ''} is already started: start another with --instance <name>`);
  if (isCluster(doc)) return startCluster(state, doc, options);
  const deadline = Date.now() + options.timeout * 1000;
  // The holder first, for the address a container's environment may name (status.podIP).
  const pod = holder(docs, doc, state, options.instance);
  state.pods[pod.key] = {ref, pause: pod.pause, containers: {}};
  writeState(state);
  docker(pod.args, {stdio: ['ignore', 'ignore', 'inherit']});
  const address = dockerOut(['inspect', '-f', `{{(index .NetworkSettings.Networks "${state.network}").IPAddress}}`, pod.pause]);
  state.pods[pod.key].address = address;
  const plan = planPod(docs, doc, state, {...options, address, images: state.images});
  writeState(state);
  for (const step of plan.steps) {
    pull(state, step.image);
    if (step.checkImageUser) nonRoot(dockerOut(['image', 'inspect', '-f', '{{.Config.User}}', step.image]), step.at);
  }
  writeState(state);
  layOut(state, plan.volumes, ref);
  const running = [], ready = [];
  for (const step of plan.steps) {
    state.pods[plan.key].containers[step.container] = step.name;
    writeState(state);
    if (step.attached) {
      say(`== ${step.at} (init)`);
      const result = io.spawn(step.args, {stdio: ['ignore', 'inherit', 'inherit'], timeout: Math.max(deadline - Date.now(), 1)});
      if (result.error || result.status !== 0) throw new Error(`${step.at} ${result.error ? `didn't finish: ${result.error.message}` : `exited ${result.status}`}`);
      continue;
    }
    docker(step.args, {stdio: ['ignore', 'ignore', 'inherit']});
    if (step.probe) docker(step.probe, {stdio: ['ignore', 'ignore', 'inherit']});
    if (!step.complete) running.push(step.name, ...(step.probe ? [`${step.name}-probe`] : []));
    if (step.sidecar) {
      if (step.healthName && !options.noWait) await healthy(state, [step.healthName], running, deadline);
    } else if (step.healthName) ready.push(step.healthName);
  }
  if (plan.pod.job) return finishJob(state, plan, deadline);
  if (!options.noWait) await healthy(state, ready, running, deadline);
  say(`${ref}${options.instance ? ` (${options.instance})` : ''} started at ${address}${options.noWait ? '' : ', ready'}`);
}
// A Job's pod runs to completion: each container must exit 0. Then it is removed, with its own
// volumes, so the Job can run again as a new pod (as a Job does after its pod is deleted).
function finishJob(state, plan, deadline) {
  const failed = [];
  for (const step of plan.steps.filter(s => s.complete)) {
    const result = io.spawn(['wait', step.name], {encoding: 'utf8', timeout: Math.max(deadline - Date.now(), 1)});
    say(`== ${step.at}`);
    io.spawn(['logs', step.name], {stdio: ['ignore', 'inherit', 'inherit']});
    if (result.error || result.stdout.trim() !== '0') failed.push(`${step.at} ${result.error ? `didn't finish: ${result.error.message}` : `exited ${result.stdout.trim()}`}`);
  }
  if (failed.length) throw new Error(failed.join('; '));
  for (const name of [...plan.steps.map(s => s.name), ...plan.steps.filter(s => s.probe).map(s => `${s.name}-probe`), plan.pause]) tryDocker(['rm', '-f', name]);
  layOut(state, {script: [`rm -rf ${shellQuote(`/w/pods/${plan.key}`)}`]}, plan.where);
  delete state.pods[plan.key];
  writeState(state);
  say(`${plan.where} completed`);
}

function started(state, docs, ref, instance) {
  const doc = find(docs, ref), pod = state.pods[podKey(doc, instance)];
  if (!pod) throw new Error(`${ref}${instance ? ` (${instance})` : ''} isn't started`);
  return pod;
}
function instanceOf(argv) {
  const at = argv.indexOf('--instance');
  if (at < 0) return [argv, undefined];
  return [[...argv.slice(0, at), ...argv.slice(at + 2)], argv[at + 1]];
}
// smoke container <ref> [<container>]: the Docker container's name, or with none the pod's network
// holder, which `docker run --network container:<it>` joins.
function container(argv) {
  const [[ref, name], instance] = instanceOf(argv), state = readState();
  const pod = started(state, docsOf(state), ref, instance);
  if (name === undefined) return pod.pause;
  if (!pod.containers[name]) throw new Error(`${ref} has no started container ${name}`);
  return pod.containers[name];
}
export function secret([name, key, ...value]) {
  const state = readState();
  if (!name || !key) throw new Error('smoke secret <name> <key> [<value>]');
  if (value.length) {
    if (state.used[name]) throw new Error(`Secret ${name} is already in a started pod: set it before starting one`);
    (state.secrets[name] ??= {})[key] = value.join(' ');
    writeState(state);
    return null;
  }
  const data = secretData(docsOf(state), state, name);
  writeState(state);
  if (!data || !Object.hasOwn(data, key)) throw new Error(`Secret ${name} has no key ${key}`);
  return text(data[key]);
}
// smoke claim <claim>: a claim's folder on the Docker host, laid out, for a script that puts files
// in it before a pod mounts it.
function claim([name]) {
  if (!/^[a-z0-9][-a-z0-9.]*$/.test(name || '')) throw new Error('smoke claim <claim name>');
  const state = readState(), rel = `claims/${name}`, at = shellQuote(`/w/${rel}`);
  layOut(state, {script: [`[ -d ${at} ] || { mkdir -p ${at} && chmod 0777 ${at}; }`]}, name);
  return `${state.root}/${rel}`;
}
function image([ref, name]) {
  const state = readState(), doc = find(docsOf(state), ref);
  const spec = podOf(doc).spec;
  const found = [...(spec.initContainers || []), ...(spec.containers || [])].find(c => c.name === name);
  if (!found) throw new Error(`${ref} has no container ${name}`);
  if (typeof state.images[found.image] !== 'string') throw new Error(state.images[found.image]?.error || `the run has no image for ${found.image}`);
  return state.images[found.image];
}

// The run: k8s/ rendered, the repository's images built, then each ci/smoke/ script in name order
// with `smoke` on its PATH and SMOKE_NETWORK, SMOKE_RENDERED (every rendered document, as JSON),
// SMOKE_IMAGES (each manifest image and the one the run runs) set; everything removed after.
export async function smoke(cfg = config()) {
  const scripts = cfg.cluster?.smokeScripts || [];
  if (!scripts.length) throw new Error('ci/smoke/ holds no scripts');
  if (fs.existsSync(statePath())) throw new Error('smoke state already exists; run smoke.mjs stop first');
  const id = `ci-smoke-${crypto.randomUUID()}`;
  const work = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'smoke-'));
  const state = {id, network: id, root: `/tmp/${id}`, work, rendered: path.join(work, 'rendered.json'), images: {}, built: [], pulled: [], secrets: {}, used: {}, pods: {}};
  writeState(state);
  let failure;
  try {
    const docs = await renderDocs(cfg, work);
    fs.writeFileSync(state.rendered, JSON.stringify(docs));
    docker(['network', 'create', '--label', `${ownerLabel}=${id}`, id], {stdio: ['ignore', 'ignore', 'inherit']});
    pull(state, smokeHelperImage);
    const built = {};
    if (cfg.cluster.image && cfg.cluster.build !== false) for (const section of clusterImages(cfg.cluster)) {
      const tag = `${id}-${section.name || 'image'}:smoke`;
      console.log(`== building ${section.image} from ${section.context || '.'}, which the pods run in its pin's place`);
      state.built.push(tag);
      writeState(state);
      buildImage(section, tag);
      built[section.image] = tag;
    }
    const known = await caches();
    // An image no started container runs (a chart's other workloads) fails only when one does.
    state.images = Object.fromEntries(podImages(docs).map(ref => { try { return [ref, cachedImage(ref, known, built)]; } catch (error) { return [ref, {error: error.message}]; } }));
    writeState(state);
    fs.writeFileSync(path.join(work, 'images.json'), JSON.stringify(state.images, null, 2));
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'smoke'), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))} "$@"\n`, {mode: 0o755});
    for (const script of scripts) {
      if (!(fs.statSync(script).mode & 0o111)) throw new Error(`${script} isn't executable: git update-index --chmod=+x ${script}`);
      console.log(`\n== ${script}`);
      run(path.resolve(script), [], {env: {SMOKE_STATE: statePath(), SMOKE_NETWORK: id, SMOKE_RENDERED: state.rendered,
        SMOKE_IMAGES: path.join(work, 'images.json'), PATH: `${bin}${path.delimiter}${process.env.PATH}`}});
    }
  } catch (error) {
    failure = error;
    try { logs(); } catch (logError) { console.log(`::warning::reading the containers' logs failed: ${logError.message}`); }
  } finally {
    try { stop(); } catch (error) { failure ??= error; console.log(`::error::smoke cleanup failed: ${error.message}`); }
  }
  if (failure) throw failure;
  console.log(`\nsmoke: ${scripts.length} script(s) passed`);
}
// Each of the run's containers' logs, and a probe's last results, when something failed.
export function logs() {
  if (!fs.existsSync(statePath())) return;
  const state = readState();
  const holders = new Set(Object.values(state.pods).filter(p => !Object.values(p.containers).includes(p.pause)).map(p => p.pause));
  for (const line of lines(dockerOut(['ps', '-a', '--filter', `label=${ownerLabel}=${state.id}`, '--format', '{{.Names}}']))) {
    if (holders.has(line)) continue;
    console.log(`::group::${line}`);
    if (line.endsWith('-probe')) io.spawn(['inspect', '-f', '{{json .State.Health}}', line], {stdio: ['ignore', 'inherit', 'inherit']});
    else io.spawn(['logs', '--tail', '200', line], {stdio: ['ignore', 'inherit', 'inherit']});
    console.log('::endgroup::');
  }
}
// Everything the run made: its containers, those its scripts put on its network or in a pod's,
// the network, the volume folders, its images and its state.
export function stop() {
  if (!fs.existsSync(statePath())) return;
  const state = readState();
  const holders = Object.values(state.pods).map(p => p.pause);
  const ids = new Set(lines(dockerOut(['ps', '-aq', '--no-trunc', '--filter', `label=${ownerLabel}=${state.id}`])));
  const network = tryDocker(['network', 'inspect', '-f', '{{range $id, $c := .Containers}}{{$id}}\n{{end}}', state.network]);
  if (network.status === 0) for (const one of lines(network.stdout)) ids.add(one);
  const holderIds = new Set([...holders, ...holders.map(h => tryDocker(['inspect', '-f', '{{.Id}}', h]).stdout.trim()).filter(Boolean)]);
  const everything = lines(dockerOut(['ps', '-aq', '--no-trunc']));
  if (holderIds.size && everything.length) for (const line of lines(tryDocker(['inspect', '-f', '{{.Id}} {{.HostConfig.NetworkMode}}', ...everything]).stdout)) {
    const [one, mode] = line.split(' ');
    if (mode?.startsWith('container:') && holderIds.has(mode.slice('container:'.length))) ids.add(one);
  }
  const errors = [];
  for (const one of ids) { const result = tryDocker(['rm', '-fv', one]); if (result.status !== 0 && !/No such container/.test(result.stderr)) errors.push(`${one}: ${result.stderr.trim()}`); }
  if (network.status === 0) { const result = tryDocker(['network', 'rm', state.network]); if (result.status !== 0) errors.push(`network: ${result.stderr.trim()}`); }
  if (!/^\/tmp\/ci-smoke-[0-9a-f-]{36}$/.test(state.root)) throw new Error('unexpected smoke folder');
  const folder = tryDocker(['run', '--rm', '--network', 'none', '-v', '/tmp:/host-tmp', '--entrypoint', 'rm', smokeHelperImage, '-rf', `/host-tmp/${path.posix.basename(state.root)}`]);
  if (folder.status !== 0) errors.push(`volume folders: ${folder.stderr.trim()}`);
  for (const tag of state.built) tryDocker(['image', 'rm', tag]);
  if (errors.length) throw new Error(`smoke cleanup failed; state kept for another try: ${errors.join('; ')}`);
  fs.rmSync(state.work, {recursive: true, force: true});
  fs.rmSync(statePath(), {force: true});
}

const commands = {
  start: async argv => start(argv),
  container: argv => container(argv),
  address: argv => { const [[ref], instance] = instanceOf(argv), state = readState(); return started(state, docsOf(state), ref, instance).address; },
  secret,
  claim,
  image,
  stop: () => stop(),
  logs: () => logs(),
};
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...argv] = process.argv.slice(2);
  try {
    if (command === undefined) await smoke();
    else if (!commands[command]) throw new Error(`smoke ${command}: the commands are ${Object.keys(commands).join(', ')}`);
    else {
      const result = await commands[command](argv);
      if (typeof result === 'string') console.log(result);
    }
  } catch (error) {
    console.error(`smoke${command ? ` ${command}` : ''}: ${error.message}`);
    process.exitCode = 1;
  }
}
