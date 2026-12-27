import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ControllerService } from '../dist/core/controllerService.js';
import { PowerShellBridge } from '../dist/platform/powershellBridge.js';
import { createBridge } from '../dist/platform/createBridge.js';
import { PolicyEngine } from '../dist/core/policyEngine.js';
import { EvidenceLogger } from '../dist/core/evidenceLogger.js';
import { AdapterRegistry } from '../dist/core/adapterRegistry.js';
import { WorkflowEngine } from '../dist/core/workflowEngine.js';
import { loadConfig } from '../dist/core/config.js';
import { readAgentAccessAcceptanceIdentity } from './lib/agentaccess-acceptance-identity.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
assert.equal(process.platform, 'win32');
const source = path.resolve(process.env.APC_AGENTACCESS_TEST_SOURCE_REPO ?? path.join(root, '.data/agentaccess-phase-b-source'));
const command = (exe, args, cwd = root) => execFileSync(exe, args, {
  cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 240000, maxBuffer: 16 * 1024 * 1024,
});
const git = (...args) => command('git', args).trim();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const clean = git('status', '--porcelain=v1') === '';
const development = process.argv.includes('--development');
assert.ok(clean || development, 'Exact acceptance requires clean tracked source.');
const readUpstreamIdentity = () => readAgentAccessAcceptanceIdentity(process.env,
  args => command('git', ['-C', source, ...args]));
const upstreamIdentity = readUpstreamIdentity();
const data = path.join(root, '.data'); fs.mkdirSync(data, { recursive: true });
const run = fs.mkdtempSync(path.join(data, 'agentaccess-phase-b-'));
const reportFile = path.join(data, 'agentaccess-phase-b-' + randomUUID() + '.json');
const runtime = path.join(run, 'runtime'); fs.mkdirSync(runtime);
const report = {
  schema: 'apc.agentaccess-phase-b.v1', scope: { checksOnly: process.argv.includes('--checks-only'), semanticsOnly: process.argv.includes('--semantics-only'), family: process.env.APC_PHASE_B_FAMILY ?? 'all' }, status: 'RUNNING', startedAt: new Date().toISOString(),
  apc: { commit: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), clean, development, node: process.version },
  agentAccess: upstreamIdentity, checks: [], semantics: [], faults: [], comparison: [],
  limitations: ['Automated synthetic Windows evidence. Owner concurrency and keyboard-only Tab: NOT RUN.',
    'RangeValue exists upstream; APC PlatformBridge has no direct RangeValue verb.',
    'Experiential post-approval human round-trip: awaiting human action; no self-approval is permitted.'],
};
const originalEnvironment = { ...process.env }, originalFetch = globalThis.fetch;
const owned = [], controllers = [], credentials = [], grants = [], sensitive = [];
const calls = [], snapshots = [], rawExecutions = [], observationIds = new Map();
let checkpoint = 'setup', target, fixture, discovery, server, secureUrl, mode = 'none', nativeMutations = 0;
let activeClient, readClient, approvalClient, lastSnapshot;
const originalMutators = Object.fromEntries(['activate', 'setText', 'scroll'].map(name => [name, PowerShellBridge.prototype[name]]));
const bin = project => path.join(source, 'src', project, 'bin/Release/net10.0-windows', project + '.dll');
const fixtureExe = path.join(root, 'native/AgentPersonalController.TestFixture/bin/Release/net10.0-windows/AgentPersonalController.TestFixture.exe');
const secureDll = bin('AgentAccess.SecureApi'), adminDll = bin('AgentAccess.Admin');
const authStore = path.join(runtime, 'authorization.json');
const auditFile = path.join(runtime, 'audit.jsonl');
const fixtureTitle = 'APC Demo Target - Phase B ' + randomUUID().slice(0, 8);
const envBase = { ...originalEnvironment, DOTNET_CLI_TELEMETRY_OPTOUT: '1' };
function start(exe, args, env = envBase) {
  const child = spawn(exe, args, { cwd: root, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.resume(); child.stderr.resume(); owned.push(child); return child;
}
async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  for (let n = 0; n < 100 && child.exitCode === null && child.signalCode === null; n++) await delay(50);
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'Owned process did not exit.');
}
function admin(...args) { return JSON.parse(command('dotnet', [adminDll, ...args, '--store', authStore])); }
function provision(capabilities, approval = 'None') {
  const credential = admin('client-create', '--name', 'APC synthetic ' + randomUUID(), '--rpm', '10000', '--concurrency', '8', '--expires', new Date(Date.now() + 3600000).toISOString());
  credentials.push(credential); sensitive.push(credential.secret);
  const grant = admin('grant', '--client', credential.clientId, '--capabilities', capabilities.join(','),
    '--process', target.processName, '--title', fixtureTitle, '--handle', target.hwnd, '--approval', approval,
    '--expires', new Date(Date.now() + 3600000).toISOString());
  grants.push(grant); return credential;
}
async function check(name, fn) {
  checkpoint = name; const details = await fn(); report.checks.push({ name, status: 'PASS', ...details });
  process.stdout.write('PASS ' + name + '\n');
}
function configFor(label) {
  const config = loadConfig(root); config.bridge.platform = 'windows'; config.bridge.requestTimeoutMs = 30000;
  config.evidence.directory = path.join(runtime, label); config.evidence.saveScreenshots = false;
  config.evidence.logTypedText = false; config.adapters.registryFile = path.join(runtime, label + '-adapters.json');
  config.adapters.socketDirectory = path.join(runtime, label + '-sockets');
  config.workflowsFile = path.join(runtime, label + '-workflows.json'); config.policy.maxActionsPerMinute = 10000;
  fs.writeFileSync(config.workflowsFile, JSON.stringify({ version: 1, workflows: [{ id: 'phase-b.journey', name: 'Synthetic journey', description: 'APC fixture only', destructive: false,
    steps: [{ command: 'select', selector: { automationId: 'SafeInvoke' } }, { command: 'activate' }, { command: 'wait', milliseconds: 0 }] }] }));
  return config;
}
async function makeController(label, backend) {
  mode = backend;
  if (backend === 'agentaccess') process.env.APC_AGENTACCESS_MUTATIONS = '1';
  else { delete process.env.APC_AGENTACCESS_MUTATIONS; delete process.env.APC_AGENTACCESS_READONLY; }
  const config = configFor(label), bridge = createBridge(config.bridge), policy = new PolicyEngine(config.policy);
  const evidence = new EvidenceLogger(config.evidence);
  const controller = new ControllerService(config, bridge, policy, evidence, new AdapterRegistry(config.adapters));
  controllers.push(controller); await controller.initialize();
  const started = await controller.startSession(target.id);
  assert.equal(started.ok, true, 'Allowlisted fixture session must start.');
  const session = started.session.id;
  const workflow = new WorkflowEngine(config.workflowsFile, controller, policy); workflow.load();
  return { controller, bridge, evidence, session, workflow };
}
const witnessScript = [
  "Add-Type -TypeDefinition @'", 'using System; using System.Runtime.InteropServices;', 'public static class ApcPhaseBWitness {',
  '[StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }',
  '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '[DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);', '}', "'@",
  '$point = New-Object ApcPhaseBWitness+Point', '[void][ApcPhaseBWitness]::GetCursorPos([ref]$point)',
  '@{ hwnd = [string][ApcPhaseBWitness]::GetForegroundWindow().ToInt64(); x = $point.X; y = $point.Y } | ConvertTo-Json -Compress',
].join('\n');
const witness = () => JSON.parse(command('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', witnessScript]));
async function stableWitness() {
  const before = witness(); assert.notEqual(before.hwnd, '0'); assert.notEqual(before.hwnd, target.hwnd, 'Target must remain background.');
  await delay(300); assert.deepEqual(witness(), before, 'Foreground/pointer must be stable.'); return before;
}
async function fixtureState() {
  const observed = await discovery.observe(target, 1500);
  const get = id => observed.elements.find(e => e.automationId === id);
  const pattern = get('FixturePatternState')?.name ?? '';
  return { text: get('FixtureText')?.value, invoke: Number(/Safe invoke count: (\d+)/.exec(get('FixtureState')?.name ?? '')?.[1]),
    toggle: /Toggle=([^;]+)/.exec(pattern)?.[1], selection: /Selection=([^;]+)/.exec(pattern)?.[1], tree: /Tree=([^;]+)/.exec(pattern)?.[1],
    scroll: Number(/Scroll=([\d.]+)/.exec(pattern)?.[1]) };
}
async function reservePort() {
  const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve)); return port;
}
async function startSecure(faultMode) {
  await stop(server);
  let dll = secureDll;
  if (faultMode) {
    const stage = path.join(run, 'fault-host'); fs.mkdirSync(stage, { recursive: true });
    for (const file of fs.readdirSync(path.dirname(secureDll))) {
      const from = path.join(path.dirname(secureDll), file); if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(stage, file));
    }
    const probe = path.join(root, 'native/AgentPersonalController.AgentAccessFaultProbe/bin/Release/net10.0-windows');
    for (const ext of ['.exe', '.dll', '.deps.json', '.runtimeconfig.json'])
      fs.copyFileSync(path.join(probe, 'AgentAccess.Provider.Worker' + ext), path.join(stage, 'AgentAccess.Provider.Worker' + ext));
    dll = path.join(stage, 'AgentAccess.SecureApi.dll');
  }
  secureUrl = 'http://127.0.0.1:' + await reservePort();
  server = start('dotnet', [dll], { ...envBase,
    AGENTACCESS_SECURE_URLS: secureUrl, AGENTACCESS_AUTH_STORE: authStore, AGENTACCESS_AUDIT_PATH: auditFile,
    AGENTACCESS_SECURE_ENABLE_ACTIONS: '1', AGENTACCESS_EXTERNAL_PIPE_ENABLED: 'false', AGENTACCESS_EXTERNAL_ENABLE_ACTIONS: 'false',
    AGENTACCESS_PROVIDER_FAULT_MODE: faultMode ?? '', APC_TEST_DIAGNOSTIC_PATH: path.join(runtime, 'fault-diagnostic.txt'), APC_TEST_TARGET_HWND: target.hwnd, APC_TEST_TARGET_PID: String(target.processId),
    Logging__LogLevel__Default: 'None', ASPNETCORE_ENVIRONMENT: 'Production', DOTNET_ENVIRONMENT: 'Production' });
  process.env.APC_AGENTACCESS_URL = secureUrl;
  for (let n = 0; ; n++) {
    try { const response = await originalFetch(secureUrl + '/v1/health', { signal: AbortSignal.timeout(1000) }); if (response.ok) break; } catch {}
    if (n > 100 || server.exitCode !== null) throw new Error('Secure server failed to start.'); await delay(100);
  }
}
function setActionClient(client) {
  activeClient = client; process.env.APC_AGENTACCESS_ACTION_CLIENT_ID = client.clientId; process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET = client.secret;
}
function safeCorrelation(details) {
  const fields = ['backend', 'idempotencyKeySha256', 'actionSnapshotId', 'actionElementId', 'pattern', 'agentAccessAction', 'postconditionVerified',
    'providerMutationDispatched', 'actionMayHaveCompleted', 'mutationOutcomeUncertain', 'approvalId'];
  return Object.fromEntries(fields.filter(key => details?.[key] !== undefined).map(key => [key, details[key]]));
}
const audit = () => fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
function correlatedAudit(keyHash, replay = false) {
  const rows = audit().filter(row => row.idempotencyKeyHash?.toLowerCase() === keyHash.toLowerCase().slice(0, 24));
  assert.ok(rows.some(row => row.operation === 'actions.execute'), 'Audit lacks original execution.');
  if (replay) assert.ok(rows.some(row => /REPLAY/i.test(row.reasonCode)), 'Audit lacks protected replay.');
  return rows.map(row => ({ sequence: row.sequence, operation: row.operation, outcome: row.outcome, reasonCode: row.reasonCode,
    errorCode: row.errorCode, targetSha256Prefix96: row.targetHash, idempotencyKeySha256Prefix96: row.idempotencyKeyHash?.toLowerCase() }));
}
async function select(app, automationId) {
  assert.equal((await app.controller.select(app.session, { automationId })).ok, true, 'Exact fixture element selection failed.');
}
async function nativeElement(automationId) {
  const observed = await discovery.observe(target, 1500);
  const element = observed.elements.find(candidate => candidate.automationId === automationId);
  assert.ok(element, `Native baseline element '${automationId}' is unavailable.`);
  return element;
}
async function prepareFamilyBaseline(row, backend) {
  const stateful = ['Expand', 'Collapse', 'ScrollForward', 'ScrollBackward'];
  if (!stateful.includes(row.family)) return;
  checkpoint = backend + '-' + row.family + '-baseline';
  const desktop = await stableWitness(), before = await fixtureState();
  let actions = 0;
  if (row.family === 'Expand' || row.family === 'Collapse') {
    const expected = row.family === 'Expand' ? 'Collapsed' : 'Expanded';
    if (before.tree !== expected) {
      const element = await nativeElement('FixtureTreeParent');
      const result = await originalMutators.activate.call(discovery, target, element);
      assert.equal(result.success, true, 'Native tree baseline preparation failed.');
      actions += 1;
    }
    assert.equal((await fixtureState()).tree, expected,
      `${row.family} must start from tree state ${expected}.`);
  } else if (row.family === 'ScrollForward') {
    let state = await fixtureState();
    for (let attempt = 0; state.scroll > 0.01 && attempt < 20; attempt += 1) {
      const element = await nativeElement('FixtureScroll');
      const result = await originalMutators.scroll.call(discovery, target, element, 'up', 'small');
      assert.equal(result.success, true, 'Native scroll baseline preparation failed.');
      actions += 1;
      const next = await fixtureState();
      if (!(next.scroll < state.scroll)) break;
      state = next;
    }
    assert.ok((await fixtureState()).scroll <= 0.01,
      'ScrollForward must start from the top baseline.');
  } else {
    let state = await fixtureState();
    if (!(state.scroll > 0.01)) {
      const element = await nativeElement('FixtureScroll');
      const result = await originalMutators.scroll.call(discovery, target, element, 'down', 'small');
      assert.equal(result.success, true, 'Native reverse-scroll baseline preparation failed.');
      actions += 1;
      state = await fixtureState();
    }
    assert.ok(state.scroll > 0.01,
      'ScrollBackward must start above the top boundary.');
  }
  const after = await fixtureState();
  assert.deepEqual(witness(), desktop, 'Fixture baseline preparation changed foreground/pointer.');
  report.checks.push({
    name: backend + '-' + row.family + '-baseline',
    status: 'PASS',
    family: row.family,
    backend,
    nativePreparationActions: actions,
    before: { tree: before.tree, scroll: before.scroll },
    after: { tree: after.tree, scroll: after.scroll },
  });
}
async function operate(app, row, backend) {
  checkpoint = backend + '-' + row.family;
  await select(app, row.id);
  const before = await fixtureState(), desktop = await stableWitness(), startIndex = calls.length, nativeBefore = nativeMutations;
  const result = row.command === 'setText' ? await app.controller.setText(app.session, row.value)
    : row.command === 'scroll' ? await app.controller.scroll(app.session, row.direction, 'small')
    : await app.controller.activate(app.session);
  if (!result.ok) { report.failedDesktop = { before: desktop, after: witness(), targetHwnd: target.hwnd };
    report.semantics.push({ family: row.family, backend, status: 'FAIL', code: result.error?.code, sessionStatus: result.session?.status, correlation: safeCorrelation(result.error?.details), target: { hwnd: target.hwnd, processId: target.processId } });
    const error = new Error('Semantic command failed.'); error.code = result.error?.code ?? 'UNVERIFIED'; throw error; }
  const after = await fixtureState(); row.verify(before, after);
  const desktopAfter = witness(); assert.deepEqual(desktopAfter, desktop, 'Semantic operation changed foreground/pointer.');
  const transaction = calls.slice(startIndex), action = transaction.filter(call => call.path === '/v1/actions');
  const record = { family: row.family, backend, status: 'PASS', session: app.session, command: result.command,
    postconditionVerified: true, foregroundBefore: desktop.hwnd, foregroundAfter: desktopAfter.hwnd,
    pointerBefore: { x: desktop.x, y: desktop.y }, pointerAfter: { x: desktopAfter.x, y: desktopAfter.y },
    correlation: safeCorrelation(result.action?.details), target: { hwnd: target.hwnd, processId: target.processId }, sessionStatus: result.session.status };
  if (backend === 'agentaccess') {
    assert.equal(nativeMutations, nativeBefore, 'AgentAccess must never fall back to native mutation.');
    assert.equal(transaction.filter(call => call.path.startsWith('/v1/snapshots/window/')).length, 1, 'Mutation requires one fresh snapshot.');
    assert.equal(transaction.filter(call => call.path === '/v1/actions/preview').length, 1);
    assert.equal(action.length, 1); assert.equal(action[0].idempotencyKeySha256, result.action.details.idempotencyKeySha256);
    assert.ok(transaction.some(call => call.path === '/v1/observations' && call.sequence > action[0].sequence), 'APC must observe after mutation.');
    assert.equal(result.action.details.actionElementId, result.action.elementId, 'Selected identity must rebind exactly.');
    const events = await app.evidence.readRecent(100, app.session);
    const executed = events.find(event => event.type === 'action.executed' && event.details?.idempotencyKeySha256 === action[0].idempotencyKeySha256);
    assert.ok(executed); assert.deepEqual(safeCorrelation(executed.details), record.correlation);
    record.audit = correlatedAudit(action[0].idempotencyKeySha256);
  }
  report.semantics.push(record); process.stdout.write('PASS ' + checkpoint + '\n');
}
try {
  discovery = new PowerShellBridge(loadConfig(root).bridge); await discovery.start();
  fixture = start(fixtureExe, [], { ...envBase, APC_TEST_FIXTURE_TITLE: fixtureTitle });
  for (let n = 0; !target; n++) {
    target = (await discovery.listTargets()).find(t => t.processId === fixture.pid && t.title === fixtureTitle);
    if (n > 100 || fixture.exitCode !== null) throw new Error('APC fixture unavailable.'); if (!target) await delay(100);
  }
  report.target = { hwnd: target.hwnd, processId: target.processId, processName: target.processName, synthetic: true };
  await check('least-privilege-exact-target-clients', async () => {
    readClient = provision(['WindowsRead', 'ObservationManage']); activeClient = provision(['SnapshotCapture', 'ActionPreview', 'ActionExecute']);
    approvalClient = provision(['SnapshotCapture', 'ActionPreview', 'ActionExecute'], 'AllActions');
    const listed = admin('list'); assert.equal(listed.grants.length, 3);
    for (const [index, expected] of [[0, ['observationmanage', 'windowsread']], [1, ['actionexecute', 'actionpreview', 'snapshotcapture']], [2, ['actionexecute', 'actionpreview', 'snapshotcapture']]])
      assert.deepEqual(String(listed.grants.find(grant => grant.clientId === credentials[index].clientId).capabilities).toLowerCase().split(/,\s*/).sort(), expected);
    process.env.APC_AGENTACCESS_CLIENT_ID = readClient.clientId; process.env.APC_AGENTACCESS_CLIENT_SECRET = readClient.secret; setActionClient(activeClient);
    return { readCapabilities: ['WindowsRead', 'ObservationManage'], actionCapabilities: ['SnapshotCapture', 'ActionPreview', 'ActionExecute'], separateClients: true, exactHandleScope: true };
  });
  await startSecure();
  globalThis.fetch = async (url, options) => {
    if (new URL(String(url)).origin !== secureUrl) return await originalFetch(url, options);
    const pathname = new URL(String(url)).pathname, method = options?.method ?? 'GET';
    const isAction = pathname.startsWith('/v1/snapshots/window/') || pathname.startsWith('/v1/actions');
    const credential = isAction ? activeClient : readClient;
    assert.equal(options.headers['X-AgentAccess-Client-Id'], credential.clientId);
    assert.equal(options.headers['X-AgentAccess-Client-Secret'], credential.secret); assert.equal(options.redirect, 'manual');
    const body = options.body ? JSON.parse(options.body) : undefined;
    const key = options.headers['Idempotency-Key']; if (key) sensitive.push(key);
    const call = { sequence: calls.length, method, path: pathname, credentialRole: isAction ? 'action' : 'read',
      ...(key ? { idempotencyKeySha256: hash(key) } : {}) }; calls.push(call);
    const response = await originalFetch(url, options); call.status = response.status;
    const payload = response.status === 204 ? undefined : await response.clone().json();
    if (pathname.startsWith('/v1/snapshots/window/') && response.ok) { lastSnapshot = payload.snapshot; snapshots.push(lastSnapshot.id); }
    if (pathname === '/v1/actions/preview') {
      assert.equal(body.action.snapshotId, lastSnapshot.id); assert.ok(lastSnapshot.elements.some(e => e.id === body.action.elementId));
    }
    if (pathname === '/v1/actions') {
      assert.ok(key); assert.notEqual(body.action.action.toLowerCase(), 'focus');
      rawExecutions.push({ request: body, key, response: payload, status: response.status });
    }
    if (pathname === '/v1/observations' && method === 'POST' && response.ok) observationIds.set(payload.sessionId, false);
    if (pathname.startsWith('/v1/observations/') && method === 'DELETE' && response.ok) observationIds.set(payload.sessionId, payload.state === 'stopped');
    return response;
  };
  for (const name of Object.keys(originalMutators)) PowerShellBridge.prototype[name] = async function (...args) {
    if (mode === 'agentaccess') throw new Error('Native fallback is forbidden.'); nativeMutations++; return await originalMutators[name].apply(this, args);
  };
  let app;
  if (!process.argv.includes('--checks-only')) {
  const value = 'APC synthetic ' + randomUUID(); sensitive.push(value);
  const rows = [
    { family: 'Value', id: 'FixtureText', command: 'setText', value, verify: (b, a) => assert.equal(a.text, value) },
    { family: 'Invoke', id: 'SafeInvoke', verify: (b, a) => assert.equal(a.invoke, b.invoke + 1) },
    { family: 'Toggle', id: 'FixtureToggle', verify: (b, a) => assert.notEqual(a.toggle, b.toggle) },
    { family: 'SelectionItem', id: 'FixtureListItemB', verify: (b, a) => assert.equal(a.selection, 'Fixture item B') },
    { family: 'Expand', id: 'FixtureTreeParent', verify: (b, a) => assert.equal(a.tree, 'Expanded') },
    { family: 'Collapse', id: 'FixtureTreeParent', verify: (b, a) => assert.equal(a.tree, 'Collapsed') },
    { family: 'ScrollForward', id: 'FixtureScroll', command: 'scroll', direction: 'down', verify: (b, a) => assert.ok(a.scroll > b.scroll) },
    { family: 'ScrollBackward', id: 'FixtureScroll', command: 'scroll', direction: 'up', verify: (b, a) => assert.ok(a.scroll < b.scroll) },
  ];
  const requestedFamily = process.env.APC_PHASE_B_FAMILY;
  if (requestedFamily) {
    const groups = { ExpandCollapse: ['Expand', 'Collapse'], Scroll: ['ScrollForward', 'ScrollBackward'] };
    const retained = groups[requestedFamily] ?? [requestedFamily];
    for (let index = rows.length - 1; index >= 0; index--) if (!retained.includes(rows[index].family)) rows.splice(index, 1);
    assert.ok(rows.length > 0, 'Unknown semantic family.');
    report.requestedFamily = requestedFamily;
  }
  app = await makeController('native', 'native');
  for (const row of rows) {
    const nativeValue = 'Native ' + value;
    sensitive.push(nativeValue);
    const nativeRow = row.family === 'Value' ? { ...row, value: nativeValue, verify: (b, a) => assert.equal(a.text, nativeValue) }
      : row.family === 'SelectionItem' ? { ...row, id: 'FixtureListItemA', verify: (b, a) => assert.equal(a.selection, 'Fixture item A') } : row;
    await prepareFamilyBaseline(row, 'native');
    await operate(app, nativeRow, 'native');
  }
  await app.controller.endSession(app.session); await app.controller.shutdown();
  app = await makeController('agentaccess', 'agentaccess');
  await check('mutation-selected-observation-session-only-reads', async () => {
    assert.equal(app.bridge.name, 'agentaccess-secure-mutation-bridge');
    assert.equal(snapshots.length, 0); assert.equal(rawExecutions.length, 0);
    assert.ok(observationIds.size > 0); assert.ok([...observationIds.values()].every(Boolean));
    return { selected: app.bridge.name, actionSnapshotsBeforeMutation: 0, observationSessions: observationIds.size };
  });
  for (const row of rows) {
    await prepareFamilyBaseline(row, 'agentaccess');
    await operate(app, row, 'agentaccess');
  }
  await check('owned-fixture-workflow', async () => {
    const desktop = await stableWitness(), before = await fixtureState();
    const result = await app.workflow.run('phase-b.journey', app.session); assert.equal(result.ok, true);
    assert.equal((await fixtureState()).invoke, before.invoke + 1); assert.deepEqual(witness(), desktop);
    return { semanticJourney: 'select -> invoke -> post-observation -> wait', verified: true };
  });
  await app.controller.endSession(app.session); await app.controller.shutdown();
  report.comparison = rows.map(row => ({ family: row.family, sameTarget: true, agentAccess: 'PASS', apcNative: 'PASS', defaultChanged: false }));
  }
  if (!process.argv.includes('--semantics-only')) {
  setActionClient(approvalClient); app = await makeController('approval', 'agentaccess');
  await check('real-server-operator-approval-separation', async () => {
    await select(app, 'SafeInvoke'); const desktop = await stableWitness(), before = await fixtureState(), index = calls.length;
    const result = await app.controller.activate(app.session); assert.equal(result.ok, false); assert.equal(result.error.code, 'OPERATOR_APPROVAL_REQUIRED');
    assert.ok(result.error.details.approvalId); assert.equal((await fixtureState()).invoke, before.invoke); assert.deepEqual(witness(), desktop);
    assert.ok(calls.slice(index).every(call => !/approval|decision/.test(call.path)));
    return { approvalId: result.error.details.approvalId, correlation: safeCorrelation(result.error.details), selfApprovalCalls: 0, providerMutationsBeforeApproval: 0, humanRoundTrip: 'AWAITING HUMAN ACTION' };
  });
  await app.controller.endSession(app.session); await app.controller.shutdown(); setActionClient(credentials[1]);
  for (const [faultMode, expected, increment] of [['nativeforeground', 'FOREGROUND_CHANGED', 0], ['nativeunknown', 'ACTION_OUTCOME_UNKNOWN', 1]]) {
    checkpoint = faultMode + '-start'; await startSecure(faultMode); app = await makeController(faultMode, 'agentaccess');
    await check(faultMode + '-fault-and-protected-replay', async () => {
      await select(app, 'SafeInvoke');
      const selected = app.controller.getSessionState(app.session).selectedElement;
      const element = app.controller.sessions.get(app.session).lastObservation.elements.find(e => e.id === selected.id);
      const desktop = await stableWitness(), before = await fixtureState(), index = calls.length;
      const failed = await app.controller.activate(app.session); assert.equal(failed.ok, false); assert.equal(failed.error.code, expected); assert.equal(failed.session.status, 'faulted');
      assert.equal((await fixtureState()).invoke, before.invoke + increment);
      const correlation = safeCorrelation(failed.error.details); assert.match(correlation.idempotencyKeySha256, /^[a-f0-9]{64}$/);
      const first = rawExecutions.at(-1), firstCalls = calls.length;
      await assert.rejects(() => app.bridge.activate(target, element), error => error.code === expected);
      const replay = rawExecutions.at(-1); assert.equal(replay.key, first.key); assert.deepEqual(replay.request, first.request); assert.deepEqual(replay.response, first.response);
      assert.equal(calls.slice(firstCalls).filter(call => call.path.startsWith('/v1/snapshots/window/') || call.path === '/v1/actions/preview').length, 0);
      assert.equal((await fixtureState()).invoke, before.invoke + increment, 'Protected replay must not redispatch.');
      checkpoint = faultMode + '-lockout';
      const blockedBefore = calls.length;
      for (const task of [() => app.controller.observe(app.session), () => app.controller.activate(app.session), () => app.controller.setText(app.session, 'unused'),
        () => app.controller.scroll(app.session, 'down'), () => app.controller.runAdapterAction(app.session, 'synthetic.unavailable'), () => app.workflow.run('phase-b.journey', app.session), () => app.controller.resume(app.session)]) {
        let blocked = false; try { const result = await task(); blocked = result.ok === false; } catch (error) { blocked = /^SESSION_/.test(error.code ?? ''); }
        assert.ok(blocked, 'Faulted authority must reject every route.');
      }
      assert.equal(calls.length, blockedBefore); assert.equal((await app.controller.endSession(app.session)).ok, true); assert.deepEqual(witness(), desktop);
      checkpoint = faultMode + '-audit';
      const record = { code: expected, sessionFaulted: true, originalCodePreserved: true, allLaterRoutesBlocked: true, ordinaryResumeRejected: true, operatorEndAvailable: true,
        freshSnapshotCount: calls.slice(index).filter(call => call.path.startsWith('/v1/snapshots/window/')).length, sameKeyReplay: true, providerMutations: increment, redispatches: 0,
        unresolvedRemainsFailure: true, foregroundUnchanged: true, pointerUnchanged: true, focusRestorationCalls: 0, correlation, audit: correlatedAudit(correlation.idempotencyKeySha256, true) };
      report.faults.push(record); return record;
    });
    await app.controller.shutdown();
  }
  }
  await check('safe-audit-evidence-and-observation-cleanup', async () => {
    assert.ok([...observationIds.values()].every(Boolean));
    const serializedAudit = JSON.stringify(audit()); for (const secret of sensitive) assert.ok(!serializedAudit.includes(secret), 'Private value in upstream audit.');
    assert.deepEqual(readUpstreamIdentity(), upstreamIdentity, 'Upstream identity changed during acceptance.');
    return { sessionsStarted: observationIds.size, sessionsStopped: [...observationIds.values()].filter(Boolean).length,
      rawSecretsOrKeysPersisted: false, upstreamSourceUnchanged: true, nativeFallbacks: 0, scrollItem: 'NOT NATURALLY EXERCISED: fixture scroll region uses ScrollPattern' };
  });
  report.status = development ? 'DEVELOPMENT_PASS' : 'PASS';
} catch (error) {
  report.status = 'FAIL'; report.failure = { checkpoint, code: error.code ?? error.name, operator: error.operator, expectedCode: ['FOREGROUND_CHANGED', 'ACTION_OUTCOME_UNKNOWN'].includes(error.expected) ? error.expected : undefined, actualCode: ['FOREGROUND_CHANGED', 'ACTION_OUTCOME_UNKNOWN'].includes(error.actual) ? error.actual : undefined, assertionLabel: error.code === 'ERR_ASSERTION' ? error.message.split('\n')[0].slice(0, 160) : undefined, lastRequests: calls.slice(-5),
    probeFailureType: fs.existsSync(path.join(runtime, 'fault-diagnostic.txt')) ? fs.readFileSync(path.join(runtime, 'fault-diagnostic.txt'), 'utf8') : undefined };
  process.stdout.write('FAIL ' + checkpoint + ': ' + (error.code ?? error.name) + '\n'); process.exitCode = 1;
} finally {
  globalThis.fetch = originalFetch;
  const failures = [];
  for (const controller of controllers.reverse()) { try { await controller.shutdown(); } catch { failures.push('controller'); } }
  try { await discovery?.stop(); } catch { failures.push('discovery'); }
  for (const child of owned.reverse()) { try { await stop(child); } catch { failures.push('owned-process'); } }
  try {
    for (const grant of grants) command('dotnet', [adminDll, 'grant-delete', '--grant', grant.grantId, '--store', authStore]);
    for (const credential of credentials) admin('client-disable', '--client', credential.clientId);
    if (credentials.length) { const listed = admin('list'); assert.equal(listed.grants.length, 0); assert.ok(listed.clients.every(client => client.disabled)); }
  } catch { failures.push('temporary-grants'); }
  for (const [name, method] of Object.entries(originalMutators)) PowerShellBridge.prototype[name] = method;
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key]; Object.assign(process.env, originalEnvironment);
  try { assert.equal(path.dirname(path.resolve(run)), data); assert.ok(path.basename(run).startsWith('agentaccess-phase-b-')); fs.rmSync(run, { recursive: true }); } catch { failures.push('runtime-removal'); }
  report.cleanup = { status: failures.length ? 'FAIL' : 'PASS', failures, grantsRemoved: grants.length, clientsDisabled: credentials.length,
    ownedProcessesStopped: owned.filter(child => child.exitCode !== null || child.signalCode !== null).length, runtimeRemoved: !fs.existsSync(run), unrelatedResourcesModified: false };
  if (failures.length) { report.status = 'FAIL'; process.exitCode = 1; }
  report.comparison = [...new Set(report.semantics.map(row => row.family))].map(family => ({ family, sameTarget: true, native: report.semantics.find(row => row.family === family && row.backend === 'native')?.status ?? 'NOT RUN', agentAccess: report.semantics.find(row => row.family === family && row.backend === 'agentaccess')?.status ?? 'NOT RUN', defaultChanged: false }));
  report.completedAt = new Date().toISOString();
  const output = JSON.stringify(report, null, 2) + '\n';
  for (const secret of sensitive) assert.ok(!output.includes(secret), 'Private value in safe report.');
  assert.ok(!output.includes(root) && !output.includes(source)); fs.writeFileSync(reportFile, output);
  process.stdout.write('RESULT ' + report.status + '; cleanup ' + report.cleanup.status + '; report ' + path.basename(reportFile) + '\n');
}
