'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 8000);
const SESSION_COOKIE = 'ipam_session';
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const DATA_DIR = process.env.IPAM_DATA_DIR
  ? path.resolve(process.env.IPAM_DATA_DIR)
  : path.join(__dirname, 'data');
const DATABASE_PATH = path.join(DATA_DIR, 'ipam.sqlite');
const EMPTY_STATE = { blocks: [], subnets: [], assignments: [] };

fs.mkdirSync(DATA_DIR, { recursive: true });
const database = new DatabaseSync(DATABASE_PATH);
database.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    username TEXT NOT NULL UNIQUE,
    password_salt BLOB NOT NULL,
    password_hash BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ipam_state (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    data_json TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  );
`);

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  response.end(JSON.stringify(value));
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let oversized = false;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        oversized = true;
        chunks.length = 0;
      } else if (!oversized) {
        chunks.push(chunk);
      }
    });
    request.on('end', () => {
      if (oversized) {
        reject(new ApiError(413, 'Request body is too large.'));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ApiError(400, 'Request body must be valid JSON.'));
      }
    });
    request.on('error', reject);
  });
}

function getCookie(request, name) {
  const cookies = request.headers.cookie || '';
  for (const pair of cookies.split(';')) {
    const separator = pair.indexOf('=');
    if (separator < 0) continue;
    if (pair.slice(0, separator).trim() === name) return pair.slice(separator + 1).trim();
  }
  return '';
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function sessionCookie(token, maxAge) {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

function createSession(response, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + SESSION_LIFETIME_MS;
  database.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(hashToken(token), userId, expiresAt);
  response.setHeader('Set-Cookie', sessionCookie(token, SESSION_LIFETIME_MS / 1000));
}

function getAuthenticatedUser(request) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const tokenHash = hashToken(token);
  const session = database.prepare(`
    SELECT users.id, users.username, sessions.expires_at
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ?
  `).get(tokenHash);
  if (!session) return null;
  if (session.expires_at <= Date.now()) {
    database.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
    return null;
  }
  return { id: session.id, username: session.username };
}

function requireUser(request) {
  const user = getAuthenticatedUser(request);
  if (!user) throw new ApiError(401, 'Please sign in to continue.');
  return user;
}

function parseIPv4(value) {
  if (typeof value !== 'string') throw new ApiError(400, 'Invalid IPv4 address in submitted data.');
  const octets = value.split('.');
  if (octets.length !== 4 || octets.some((part) => !/^\d{1,3}$/.test(part))) {
    throw new ApiError(400, 'Invalid IPv4 address in submitted data.');
  }
  const numbers = octets.map(Number);
  if (numbers.some((octet) => octet < 0 || octet > 255)) {
    throw new ApiError(400, 'Invalid IPv4 address in submitted data.');
  }
  return numbers.reduce((result, octet) => result * 256 + octet, 0);
}

function getCIDRRange(value) {
  if (typeof value !== 'string') throw new ApiError(400, 'Invalid subnet CIDR in submitted data.');
  const parts = value.split('/');
  if (parts.length !== 2 || !/^\d{1,2}$/.test(parts[1])) {
    throw new ApiError(400, 'Invalid subnet CIDR in submitted data.');
  }
  const prefix = Number(parts[1]);
  if (prefix < 0 || prefix > 32) throw new ApiError(400, 'Invalid subnet CIDR in submitted data.');
  const address = parseIPv4(parts[0]);
  const size = 2 ** (32 - prefix);
  const start = Math.floor(address / size) * size;
  return { start, end: start + size - 1, prefix };
}

function requiredText(value, label, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw new ApiError(400, `${label} is missing or too long.`);
  }
}

function validateState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Array.isArray(value.blocks) || !Array.isArray(value.subnets) || !Array.isArray(value.assignments)) {
    throw new ApiError(400, 'IPAM data has an invalid format.');
  }
  if (value.blocks.length > 5000 || value.subnets.length > 10000 || value.assignments.length > 100000) {
    throw new ApiError(400, 'IPAM data exceeds the supported size.');
  }

  const blockIds = new Set();
  const blockRanges = new Map();
  for (const block of value.blocks) {
    if (!block || typeof block !== 'object') throw new ApiError(400, 'Invalid network block in submitted data.');
    requiredText(block.id, 'Network block ID', 100);
    requiredText(block.name, 'Network name', 80);
    blockRanges.set(block.id, getCIDRRange(block.cidr));
    if (blockIds.has(block.id)) throw new ApiError(400, 'Network block IDs must be unique.');
    blockIds.add(block.id);
  }

  const subnetIds = new Set();
  const subnetRanges = new Map();
  for (const subnet of value.subnets) {
    if (!subnet || typeof subnet !== 'object') throw new ApiError(400, 'Invalid subnet in submitted data.');
    requiredText(subnet.id, 'Subnet ID', 100);
    requiredText(subnet.name, 'Subnet label', 80);
    const subnetRange = getCIDRRange(subnet.cidr);
    if (!blockIds.has(subnet.blockId)) throw new ApiError(400, 'A subnet refers to a missing network block.');
    const blockRange = blockRanges.get(subnet.blockId);
    if (subnetRange.start < blockRange.start || subnetRange.end > blockRange.end) {
      throw new ApiError(400, 'A subnet is outside its parent network block.');
    }
    if (subnetIds.has(subnet.id)) throw new ApiError(400, 'Subnet IDs must be unique.');
    subnetIds.add(subnet.id);
    subnetRanges.set(subnet.id, subnetRange);
  }

  const assignedAddresses = new Set();
  const assignmentIds = new Set();
  for (const assignment of value.assignments) {
    if (!assignment || typeof assignment !== 'object') throw new ApiError(400, 'Invalid IP assignment in submitted data.');
    requiredText(assignment.id, 'Assignment ID', 100);
    requiredText(assignment.device, 'Device name', 100);
    if (assignmentIds.has(assignment.id)) throw new ApiError(400, 'Assignment IDs must be unique.');
    assignmentIds.add(assignment.id);
    if (assignment.owner !== undefined && (typeof assignment.owner !== 'string' || assignment.owner.length > 100)) {
      throw new ApiError(400, 'Assignment owner is too long.');
    }
    if (typeof assignment.subnetId !== 'string' || !subnetIds.has(assignment.subnetId)) {
      throw new ApiError(400, 'An IP assignment refers to a missing subnet.');
    }
    const address = parseIPv4(assignment.ip);
    if (assignedAddresses.has(address)) throw new ApiError(400, 'IP assignments must not contain duplicate addresses.');
    const subnetRange = subnetRanges.get(assignment.subnetId);
    const firstUsable = subnetRange.prefix <= 30 ? subnetRange.start + 1 : subnetRange.start;
    const lastUsable = subnetRange.prefix <= 30 ? subnetRange.end - 1 : subnetRange.end;
    if (address < firstUsable || address > lastUsable) {
      throw new ApiError(400, 'An assigned IP address is not usable in its subnet.');
    }
    assignedAddresses.add(address);
    if (assignment.createdAt !== undefined && (typeof assignment.createdAt !== 'string' || assignment.createdAt.length > 80)) {
      throw new ApiError(400, 'Assignment date is invalid.');
    }
  }

  return {
    blocks: value.blocks,
    subnets: value.subnets,
    assignments: value.assignments
  };
}

function stateIsEmpty(state) {
  return state.blocks.length === 0 && state.subnets.length === 0 && state.assignments.length === 0;
}

function getStoredState(userId) {
  const row = database.prepare('SELECT data_json, revision FROM ipam_state WHERE user_id = ?').get(userId);
  if (!row) throw new ApiError(500, 'IPAM storage has not been initialized.');
  const state = JSON.parse(row.data_json);
  return { state, revision: row.revision, empty: stateIsEmpty(state) };
}

function updateState(userId, state, revision) {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new ApiError(400, 'Invalid data revision.');
  const result = database.prepare(`
    UPDATE ipam_state
    SET data_json = ?, revision = revision + 1, updated_at = ?
    WHERE user_id = ? AND revision = ?
  `).run(JSON.stringify(state), Date.now(), userId, revision);
  if (Number(result.changes) !== 1) {
    throw new ApiError(409, 'IPAM data changed in another tab. Reload the page before saving again.');
  }
  return { state, revision: revision + 1, empty: stateIsEmpty(state) };
}

function migrateState(userId, state) {
  const current = getStoredState(userId);
  if (!current.empty || current.revision !== 0) {
    throw new ApiError(409, 'The server already has IPAM data. The browser backup was not imported.');
  }
  return updateState(userId, state, current.revision);
}

function validateCredentials(body, setup) {
  if (!body || typeof body !== 'object') throw new ApiError(400, 'Enter a username and password.');
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    throw new ApiError(400, 'Username must be 3–32 characters: letters, numbers, dots, underscores, or hyphens.');
  }
  if (setup && (password.length < 12 || password.length > 128)) {
    throw new ApiError(400, 'Choose a password between 12 and 128 characters.');
  }
  if (!setup && (password.length === 0 || password.length > 128)) {
    throw new ApiError(400, 'Enter your password.');
  }
  return { username, password };
}

function setupAccount(response, body) {
  const { username, password } = validateCredentials(body, true);
  const salt = crypto.randomBytes(16);
  const passwordHash = crypto.scryptSync(password, salt, 64);
  database.exec('BEGIN IMMEDIATE');
  try {
    const existing = database.prepare('SELECT id FROM users WHERE id = 1').get();
    if (existing) throw new ApiError(409, 'An owner account already exists. Please sign in.');
    database.prepare(`
      INSERT INTO users (id, username, password_salt, password_hash, created_at)
      VALUES (1, ?, ?, ?, ?)
    `).run(username, salt, passwordHash, Date.now());
    database.prepare(`
      INSERT INTO ipam_state (user_id, data_json, revision, updated_at)
      VALUES (1, ?, 0, ?)
    `).run(JSON.stringify(EMPTY_STATE), Date.now());
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  createSession(response, 1);
  return { username };
}

function loginAccount(response, body) {
  const { username, password } = validateCredentials(body, false);
  const user = database.prepare('SELECT id, username, password_salt, password_hash FROM users WHERE id = 1').get();
  if (!user || user.username !== username) throw new ApiError(401, 'Incorrect username or password.');
  const passwordHash = crypto.scryptSync(password, user.password_salt, user.password_hash.length);
  if (!crypto.timingSafeEqual(passwordHash, user.password_hash)) {
    throw new ApiError(401, 'Incorrect username or password.');
  }
  createSession(response, user.id);
  return { username: user.username };
}

function sendStatic(response, pathname) {
  const files = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/index.html': ['index.html', 'text/html; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/styles.css': ['styles.css', 'text/css; charset=utf-8']
  };
  const file = files[pathname];
  if (!file) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('Not found');
    return;
  }
  const content = fs.readFileSync(path.join(__dirname, file[0]));
  response.writeHead(200, {
    'Content-Type': file[1],
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(content);
}

const server = http.createServer(async (request, response) => {
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");

  let url;
  try {
    url = new URL(request.url, `http://${HOST}:${PORT}`);
    if (url.pathname === '/api/auth/status' && request.method === 'GET') {
      const user = getAuthenticatedUser(request);
      const ownerExists = Boolean(database.prepare('SELECT id FROM users WHERE id = 1').get());
      sendJson(response, 200, {
        setupRequired: !ownerExists,
        authenticated: Boolean(user),
        username: user ? user.username : null
      });
      return;
    }
    if (url.pathname === '/api/auth/setup' && request.method === 'POST') {
      const body = await readJson(request);
      const result = setupAccount(response, body);
      sendJson(response, 201, result);
      return;
    }
    if (url.pathname === '/api/auth/login' && request.method === 'POST') {
      const body = await readJson(request);
      sendJson(response, 200, loginAccount(response, body));
      return;
    }
    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      const token = getCookie(request, SESSION_COOKIE);
      if (token) database.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
      sendJson(response, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      const user = requireUser(request);
      if (url.pathname === '/api/state' && request.method === 'GET') {
        sendJson(response, 200, getStoredState(user.id));
        return;
      }
      if (url.pathname === '/api/state' && request.method === 'PUT') {
        const body = await readJson(request);
        const state = validateState(body.state);
        sendJson(response, 200, updateState(user.id, state, body.revision));
        return;
      }
      if (url.pathname === '/api/migrate' && request.method === 'POST') {
        const body = await readJson(request);
        const state = validateState(body.state);
        sendJson(response, 200, migrateState(user.id, state));
        return;
      }
      throw new ApiError(404, 'API endpoint not found.');
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      throw new ApiError(405, 'Method not allowed.');
    }
    sendStatic(response, url.pathname);
  } catch (error) {
    if (response.headersSent) {
      response.destroy(error);
      return;
    }
    if (error instanceof ApiError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }
    console.error(error);
    sendJson(response, 500, { error: 'The local IPAM server encountered an error.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Subnet IPAM is running at http://${HOST}:${PORT}`);
  console.log(`Database: ${DATABASE_PATH}`);
});
