'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const HOST = '127.0.0.1';
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subnet-ipam-test-'));
let serverProcess;
let baseUrl;
let cookie;

async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, HOST, resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (serverProcess.exitCode !== null) throw new Error('Test server exited before becoming ready.');
    try {
      const response = await fetch(`${baseUrl}/api/auth/status`);
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('Test server did not become ready.');
}

async function request(pathname, { method = 'GET', body, authenticated = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (authenticated && cookie) headers.Cookie = cookie;
  return fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

before(async () => {
  const port = await reservePort();
  baseUrl = `http://${HOST}:${port}`;
  serverProcess = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), IPAM_DATA_DIR: testDataDir },
    stdio: 'ignore'
  });
  await waitForServer();
});

after(async () => {
  if (serverProcess && serverProcess.exitCode === null) {
    serverProcess.kill();
    await new Promise((resolve) => serverProcess.once('exit', resolve));
  }
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

test('owner login protects state and migration persists once', async () => {
  const statusResponse = await request('/api/auth/status', { authenticated: false });
  assert.equal((await statusResponse.json()).setupRequired, true);

  const deniedResponse = await request('/api/state', { authenticated: false });
  assert.equal(deniedResponse.status, 401);

  const setupResponse = await request('/api/auth/setup', {
    method: 'POST',
    authenticated: false,
    body: { username: 'test_owner', password: 'Only-For-Tests-123!' }
  });
  assert.equal(setupResponse.status, 201);
  cookie = setupResponse.headers.get('set-cookie').split(';', 1)[0];

  const importedState = {
    blocks: [{ id: 'block-1', name: 'Test network', cidr: '10.10.0.0/16' }],
    subnets: [{ id: 'subnet-1', blockId: 'block-1', name: 'Office', cidr: '10.10.1.0/24' }],
    assignments: [{ id: 'assignment-1', subnetId: 'subnet-1', ip: '10.10.1.12', device: 'test-device', owner: 'Test owner', createdAt: '2026-01-01' }]
  };
  const migrationResponse = await request('/api/migrate', { method: 'POST', body: { state: importedState } });
  assert.equal(migrationResponse.status, 200);
  const migrated = await migrationResponse.json();
  assert.deepEqual(migrated.state, importedState);
  assert.equal(migrated.revision, 1);

  const duplicateMigration = await request('/api/migrate', { method: 'POST', body: { state: importedState } });
  assert.equal(duplicateMigration.status, 409);

  const updateResponse = await request('/api/state', {
    method: 'PUT',
    body: { state: importedState, revision: migrated.revision }
  });
  assert.equal(updateResponse.status, 200);
  const updated = await updateResponse.json();

  const staleUpdate = await request('/api/state', {
    method: 'PUT',
    body: { state: importedState, revision: migrated.revision }
  });
  assert.equal(staleUpdate.status, 409);

  const storedResponse = await request('/api/state');
  const stored = await storedResponse.json();
  assert.equal(stored.revision, updated.revision);
  assert.equal(stored.state.assignments[0].ip, '10.10.1.12');
});
