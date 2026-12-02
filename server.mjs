import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HuaweiRouterClient } from './router-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) {
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}

const PORT = process.env.PORT || 3456;
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

const isMock = process.argv.includes('--mock') || process.env.MOCK_ROUTER === '1';

const routerConfig = {
  host: process.env.ROUTER_HOST || '192.168.1.1',
  username: process.env.ROUTER_USER || 'admin',
  password: process.env.ROUTER_PASS || '',
};

const client = new HuaweiRouterClient({
  ...routerConfig,
  mock: isMock,
  onStep: ({ status, fnName, detail }) => {
    recentCommands.unshift({
      mark: status === 'ok' ? '✓' : status === 'error' ? '✗' : '…',
      action: fnName,
      status: status === 'error' ? 'error' : 'ok',
      detail: detail || status,
      ms: 0,
      at: new Date().toLocaleTimeString(),
    });
    if (recentCommands.length > 60) recentCommands.length = 60;
  },
});

let queue = Promise.resolve();
let queueDepth = 0;
let currentCommand = null;
const recentCommands = [];

function runSerialized(label, fn) {
  queueDepth++;
  const run = async () => {
    currentCommand = label;
    const t0 = Date.now();
    try {
      const result = await fn();
      const ms = Date.now() - t0;
      const devCount = result?.devices?.length;
      const detail = devCount != null
        ? `devices=${devCount}, qos=${result?.filters?.qosEnabled ? 'ON' : 'OFF'}, wlanFilter=${result?.filters?.wlanEnabled ? 'ON' : 'OFF'}`
        : 'completed';
      recentCommands.unshift({
        mark: '✓',
        action: label,
        status: 'ok',
        detail,
        ms,
        at: new Date().toLocaleTimeString(),
      });
      if (recentCommands.length > 40) recentCommands.length = 40;
      return result;
    } catch (err) {
      recentCommands.unshift({
        mark: '✗',
        action: label,
        status: 'error',
        detail: err.message || 'Unknown error',
        ms: Date.now() - t0,
        at: new Date().toLocaleTimeString(),
      });
      if (recentCommands.length > 40) recentCommands.length = 40;
      throw err;
    } finally {
      currentCommand = null;
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {}).finally(() => {
    queueDepth = Math.max(0, queueDepth - 1);
  });
  return next;
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function loadSavedState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (!parsed.customNames) parsed.customNames = {};
      return parsed;
    }
  } catch {}
  return {
    lastSyncAt: 0,
    devices: [],
    customNames: {},
    maxSpeedMbps: 36.9,
    maxDownMbps: 36.9,
    maxUpMbps: 4.1,
    wanStats: null,
    filters: {},
    live: { rxMbps: 0, txMbps: 0, rxMBps: 0, txMBps: 0 },
    usage: {
      todayDate: todayKey(),
      todayRxBytes: 0,
      todayTxBytes: 0,
      peakDownMbpsToday: 0,
      peakUpMbpsToday: 0,
      lastWanRxBytes: null,
      lastWanTxBytes: null,
      lastWanTs: null,
      dailyHistory: {},
    },
  };
}

let appState = loadSavedState();

function saveStateToDisk() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(appState, null, 2), 'utf8');
  } catch {}
}

function applyRouterSnapshot(data) {
  const today = todayKey();
  const u = appState.usage || {
    todayDate: today,
    todayRxBytes: 0,
    todayTxBytes: 0,
    peakDownMbpsToday: 0,
    peakUpMbpsToday: 0,
    lastWanRxBytes: null,
    lastWanTxBytes: null,
    lastWanTs: null,
    dailyHistory: {},
  };

  if (u.todayDate !== today) {
    u.dailyHistory[u.todayDate] = {
      rxBytes: u.todayRxBytes,
      txBytes: u.todayTxBytes,
      peakDownMbps: u.peakDownMbpsToday,
      peakUpMbps: u.peakUpMbpsToday,
    };
    u.todayDate = today;
    u.todayRxBytes = 0;
    u.todayTxBytes = 0;
    u.peakDownMbpsToday = 0;
    u.peakUpMbpsToday = 0;
  }

  let live = appState.live || { rxMbps: 0, txMbps: 0, rxMBps: 0, txMBps: 0 };
  if (data.wanStats) {
    const { rxBytes, txBytes, timestamp } = data.wanStats;
    if (u.lastWanRxBytes != null && u.lastWanTs && timestamp > u.lastWanTs) {
      const dt = (timestamp - u.lastWanTs) / 1000;
      const dRx = rxBytes >= u.lastWanRxBytes ? rxBytes - u.lastWanRxBytes : rxBytes;
      const dTx = txBytes >= u.lastWanTxBytes ? txBytes - u.lastWanTxBytes : txBytes;
      u.todayRxBytes += dRx;
      u.todayTxBytes += dTx;

      const rxMbps = Number(((dRx * 8) / dt / 1e6).toFixed(2));
      const txMbps = Number(((dTx * 8) / dt / 1e6).toFixed(2));
      const rxMBps = Number((dRx / dt / (1024 * 1024)).toFixed(2));
      const txMBps = Number((dTx / dt / (1024 * 1024)).toFixed(2));
      live = { rxMbps, txMbps, rxMBps, txMBps };

      if (rxMbps > u.peakDownMbpsToday) u.peakDownMbpsToday = rxMbps;
      if (txMbps > u.peakUpMbpsToday) u.peakUpMbpsToday = txMbps;
    }
    u.lastWanRxBytes = rxBytes;
    u.lastWanTxBytes = txBytes;
    u.lastWanTs = timestamp;
  }

  const customNames = appState.customNames || {};
  const devicesWithNames = (data.devices || []).map((d) => ({
    ...d,
    customName: customNames[d.mac] || null,
  }));

  appState = {
    lastSyncAt: Date.now(),
    devices: devicesWithNames,
    customNames,
    maxSpeedMbps: data.maxSpeedMbps,
    maxDownMbps: data.maxDownMbps,
    maxUpMbps: data.maxUpMbps,
    wanStats: data.wanStats,
    filters: data.filters,
    live,
    usage: u,
  };
  saveStateToDisk();
  return appState;
}

async function syncFromRouter(label = 'Syncing router state (192.168.1.1)') {
  const data = await runSerialized(label, () => client.withSession(() => client.getDevicesAndFilters()));
  return applyRouterSnapshot(data);
}

// Background sync every 20s when queue is idle
setInterval(() => {
  if (queueDepth > 0) return;
  syncFromRouter().catch(() => {});
}, 20000);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 65536) req.destroy(new Error('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

    if (req.method === 'GET' && url.pathname === '/') {
      const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // Instant cached state (< 2 ms)
    if (req.method === 'GET' && url.pathname === '/api/state') {
      if (!appState.lastSyncAt) {
        await syncFromRouter(isMock ? 'Loading virtual router snapshot' : 'Initial router sync');
      }
      return sendJson(res, 200, { ok: true, isMock, ...appState, activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/sync') {
      const snap = await syncFromRouter('Manual scan & sync (192.168.1.1)');
      return sendJson(res, 200, { ok: true, ...snap, activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'GET' && url.pathname === '/api/devices') {
      const snap = await syncFromRouter('Fetching devices & filters');
      return sendJson(res, 200, { ok: true, ...snap, activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/rename') {
      const body = await readJsonBody(req);
      if (!body.mac) return sendJson(res, 400, { ok: false, error: 'Missing mac' });
      const upperMac = body.mac.trim().toUpperCase();
      const clean = String(body.name || '').trim().slice(0, 40);
      appState.customNames = appState.customNames || {};
      if (clean) appState.customNames[upperMac] = clean;
      else delete appState.customNames[upperMac];
      appState.devices = (appState.devices || []).map((d) =>
        d.mac === upperMac ? { ...d, customName: clean || null } : d
      );
      saveStateToDisk();
      return sendJson(res, 200, { ok: true, ...appState, activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/block') {
      const body = await readJsonBody(req);
      if (!body.mac) return sendJson(res, 400, { ok: false, error: 'Missing mac' });
      const data = await runSerialized(`Blocking ${body.mac} (Wi-Fi/LAN MAC Filter)`, () =>
        client.withSession(() => client.blockDevice(body))
      );
      return sendJson(res, 200, { ok: true, ...applyRouterSnapshot(data), activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/unblock') {
      const body = await readJsonBody(req);
      if (!body.mac) return sendJson(res, 400, { ok: false, error: 'Missing mac' });
      const data = await runSerialized(`Unblocking ${body.mac}`, () =>
        client.withSession(() => client.unblockDevice(body))
      );
      return sendJson(res, 200, { ok: true, ...applyRouterSnapshot(data), activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/limit') {
      const body = await readJsonBody(req);
      if (!body.mac || (!body.mbps && !body.downMbps && !body.upMbps && !body.surfMbps)) {
        return sendJson(res, 400, { ok: false, error: 'Missing mac or speed limit' });
      }
      const data = await runSerialized(`Setting QoS speed cap on ${body.mac}`, () =>
        client.withSession(() => client.setSpeedLimit(body))
      );
      return sendJson(res, 200, { ok: true, ...applyRouterSnapshot(data), activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/low-priority') {
      const body = await readJsonBody(req);
      if (!body.mac) return sendJson(res, 400, { ok: false, error: 'Missing mac' });
      const data = await runSerialized(`Setting Low Priority (Q0) on ${body.mac}`, () =>
        client.withSession(() => client.setLowPriority(body))
      );
      return sendJson(res, 200, { ok: true, ...applyRouterSnapshot(data), activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/unlimit') {
      const body = await readJsonBody(req);
      if (!body.mac) return sendJson(res, 400, { ok: false, error: 'Missing mac' });
      const data = await runSerialized(`Clearing QoS rules for ${body.mac}`, () =>
        client.withSession(() => client.removeSpeedLimit(body))
      );
      return sendJson(res, 200, { ok: true, ...applyRouterSnapshot(data), activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/url-block') {
      const body = await readJsonBody(req);
      if (!body.mac) return sendJson(res, 400, { ok: false, error: 'Missing mac' });
      const data = await runSerialized(`Blocking sites for ${body.mac}`, () =>
        client.withSession(() => client.setUrlBlock(body))
      );
      return sendJson(res, 200, { ok: true, ...applyRouterSnapshot(data), activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'POST' && url.pathname === '/api/url-unblock') {
      const body = await readJsonBody(req);
      if (!body.mac) return sendJson(res, 400, { ok: false, error: 'Missing mac' });
      const data = await runSerialized(`Unblocking sites for ${body.mac}`, () =>
        client.withSession(() => client.clearUrlBlock(body))
      );
      return sendJson(res, 200, { ok: true, ...applyRouterSnapshot(data), activity: { currentCommand, recentCommands } });
    }

    if (req.method === 'GET' && url.pathname === '/api/debug-parental') {
      const rawHtml = await runSerialized('Debug ParentalCtrl template page', () =>
        client.withSession(async () => (await client.session.authedGet('/html/bbsp/parentalctrl/parentalctrltemplate.asp')).body)
      );
      const safeHtml = rawHtml
        .replace(/(id="hwonttoken"[^>]*value=")[^"]+(")/gi, '$1[REDACTED_TOKEN]$2')
        .replace(/(name="onttoken"[^>]*value=")[^"]+(")/gi, '$1[REDACTED_TOKEN]$2')
        .replace(/(value=")[0-9a-f]{32,}(")/gi, '$1[REDACTED_TOKEN]$2');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(safeHtml);
    }

    if (req.method === 'GET' && url.pathname === '/api/debug-qos') {
      const html = await runSerialized('Debug QoS page', () =>
        client.withSession(async () => (await client.session.authedGet('/html/bbsp/qosconfig/qosconfig.asp')).body)
      );
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(html);
    }

    if (req.method === 'POST' && url.pathname === '/api/clear-logs') {
      recentCommands.length = 0;
      return sendJson(res, 200, { ok: true, activity: { currentCommand, recentCommands } });
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || 'Internal error' });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n=============================================================`);
  if (isMock) {
    console.log(` 🛡️  VIRTUAL / MOCK MODE ACTIVE (Safe Sandbox)`);
    console.log(`    Zero network traffic is sent to 192.168.1.1.`);
    console.log(`    All router responses are safely simulated from router-dump.`);
  } else {
    console.log(` 📡 LIVE ROUTER MODE (Connecting to ${routerConfig.host})`);
  }
  console.log(` 🌐 Dashboard running at: http://127.0.0.1:${PORT}`);
  console.log(`=============================================================\n`);
  syncFromRouter(isMock ? 'Virtual router state loaded' : 'Initial router sync').catch(() => {});
});