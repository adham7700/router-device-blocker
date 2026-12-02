import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ============================================================================
// 1. ROUTER CONFIG & SHARED SESSION STATE
// ============================================================================
const ROUTER_HOST = process.env.ROUTER_HOST || '192.168.1.1';
const ROUTER_USER = process.env.ROUTER_USER || 'admin';
let ROUTER_PASS = process.env.ROUTER_PASS || '';

// Auto-load credentials from .env if not passed in environment variables
if (!ROUTER_PASS) {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && m[1] === 'ROUTER_PASS') {
        ROUTER_PASS = m[2].trim();
      }
    }
  }
}

let cookies = ['Cookie=body:Language:english:id=-1'];
let isLoggedIn = false;

// ============================================================================
// 2. LOW-LEVEL HELPERS (Talking to the Router over HTTPS)
// ============================================================================

// Sends a single GET or POST request to https://192.168.1.1
function sendRequest(urlPath, method = 'GET', body = null) {
  return new Promise((resolve, reject) => {
    // Match Referer to the page inside RequestFile=... (router checks this!)
    const rfMatch = urlPath.match(/RequestFile=([^&]+)/);
    const referer = rfMatch
      ? `https://${ROUTER_HOST}/${rfMatch[1]}`
      : `https://${ROUTER_HOST}/`;

    const headers = {
      'User-Agent': 'Mozilla/5.0',
      Referer: referer,
      'X-Requested-With': 'XMLHttpRequest',
      Connection: 'close', // Prevents Huawei ECONNABORTED hang-ups
      Cookie: cookies.join('; '),
    };

    if (body !== null) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(body);
    }

    const req = https.request(
      {
        hostname: ROUTER_HOST,
        port: 443,
        path: urlPath,
        method,
        agent: false,
        rejectUnauthorized: false, // Trust router's self-signed HTTPS cert
        timeout: 20000,
        headers,
      },
      (res) => {
        // Save any new cookies the router sends back (like sid=...)
        const setCookie = res.headers['set-cookie'];
        if (setCookie) {
          for (const sc of setCookie) {
            const pair = sc.split(';')[0];
            const name = pair.split('=')[0];
            cookies = cookies.filter((c) => !c.startsWith(name + '='));
            cookies.push(pair);
          }
        }

        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );

    req.on('timeout', () => req.destroy(new Error('Router timed out')));
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

// Checks if the router kicked us back to the login screen
function sessionExpired(html) {
  return /login\.cgi|var\s+LockLeftTime|GetRandCount\.asp|top\.location\.replace/i.test(html || '');
}

// Finds the hidden one-time CSRF token inside a router HTML page
function extractToken(html) {
  const match =
    html.match(/id="hwonttoken"[^>]*value="([^"]+)"/i) ||
    html.match(/name="onttoken"[^>]*value="([^"]+)"/i) ||
    html.match(/value="([0-9a-f]{32,})"/i);
  return match ? match[1] : '';
}

// Converts Huawei's \x2e / \x3a hex escapes back into normal text (. and :)
function decodeHex(str) {
  return str.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );
}

// Splits a Huawei JS constructor call like: "a","b","c" into ['a', 'b', 'c']
function parseArgs(str) {
  return [...str.matchAll(/"([^"]*)"/g)].map((m) => decodeHex(m[1]));
}

// ============================================================================
// 3. LOGIN, OPEN PAGE & SEND ACTION
// ============================================================================

export async function login() {
  if (!ROUTER_PASS) throw new Error('Set ROUTER_PASS before logging in.');

  // Reset cookies and check if login is temporarily locked
  cookies = ['Cookie=body:Language:english:id=-1'];
  const home = await sendRequest('/', 'GET');
  const lock = home.body.match(/var LockLeftTime = '(\d+)'/);
  if (lock && Number(lock[1]) > 0) {
    throw new Error(`Router login locked for ${lock[1]} seconds.`);
  }

  // Step 1: Get one-time login token
  const tokenRes = await sendRequest('/asp/GetRandCount.asp', 'POST', '');
  const loginToken = tokenRes.body.replace(/^\uFEFF/, '').trim();

  // Step 2: Send username + Base64 password + token
  const form = new URLSearchParams({
    UserName: ROUTER_USER,
    PassWord: Buffer.from(ROUTER_PASS, 'utf8').toString('base64'),
    Language: 'english',
    'x.X_HW_Token': loginToken,
  }).toString();

  const res = await sendRequest('/login.cgi', 'POST', form);
  const gotSid = cookies.some((c) => c.includes('sid='));
  if (!gotSid || !res.body.includes('index.asp')) {
    throw new Error('Login failed. Check username/password.');
  }

  isLoggedIn = true;
}

// Opens any router page (automatically logs in if session expired)
export async function openPage(urlPath) {
  if (!isLoggedIn) await login();
  let res = await sendRequest(urlPath, 'GET');

  if (sessionExpired(res.body)) {
    isLoggedIn = false;
    await login();
    res = await sendRequest(urlPath, 'GET');
  }
  return res.body;
}

// Sends a POST change to a router .cgi endpoint and checks for errors
export async function sendAction(cgiUrl, formFields, token) {
  const params = new URLSearchParams({ ...formFields, 'x.X_HW_Token': token }).toString();
  const res = await sendRequest(cgiUrl, 'POST', params);

  if (res.status >= 400) {
    const errCode = res.body.match(/ErrCode\s*=\s*['"]?([^'";\s]+)/i)?.[1] || '';
    throw new Error(`Router rejected request (HTTP ${res.status} ${errCode})`);
  }
  if (sessionExpired(res.body)) {
    isLoggedIn = false;
    throw new Error('Session expired during request.');
  }
  return res.body;
}

export async function logout() {
  if (!isLoggedIn) return;
  const tokRes = await sendRequest('/html/ssmp/common/GetRandToken.asp', 'POST', '');
  const token = tokRes.body.replace(/^\uFEFF/, '').trim();
  await sendRequest(
    '/logout.cgi?RequestFile=html/logout.html',
    'POST',
    `x.X_HW_Token=${encodeURIComponent(token)}`
  );
  isLoggedIn = false;
}

// ============================================================================
// 4. TASK FUNCTIONS (One Simple Function Per Task)
// ============================================================================

// TASK 1: List all devices known to the router (handles both USERDevice and USERDeviceNew)
export async function getDevices() {
  const html = await openPage('/html/bbsp/common/GetLanUserDevInfo.asp');
  const devices = [];

  for (const match of html.matchAll(/new\s+USERDevice(?:New)?\(([^)]+)\)/g)) {
    const a = parseArgs(match[1]);
    if (a.length < 10) continue;
    devices.push({
      ip: a[1],
      mac: a[2].toUpperCase(),
      port: a[3],      // e.g. SSID1, SSID5
      status: a[6],    // Online / Offline
      portType: a[7],  // WIFI / ETH
      name: a[9] || a[2],
    });
  }
  return devices;
}

// TASK 2: Block a Wi-Fi device by MAC on both 2.4 GHz (SSID-1) and 5 GHz (SSID-5)
export async function blockDevice(mac, deviceName = 'Blocked') {
  const upperMac = mac.trim().toUpperCase();
  const pageUrl = '/html/bbsp/wlanmacfilter/wlanmacfilter.asp';
  const reqFile = 'html/bbsp/wlanmacfilter/wlanmacfilter.asp';

  // Open the Wi-Fi MAC Filter page to read current state & fresh token
  let html = await openPage(pageUrl);
  let token = extractToken(html);

  // Make sure Wi-Fi MAC Blacklist mode is turned ON (0 = Blacklist)
  const isEnabled = /var\s+enableFilter\s*=\s*'1'/.test(html);
  if (!isEnabled) {
    html = await sendAction(
      `/html/bbsp/wlanmacfilter/set.cgi?x=InternetGatewayDevice.X_HW_Security&RequestFile=${reqFile}`,
      { 'x.WlanMacFilterRight': '1', 'x.WlanMacFilterPolicy': '0' },
      token
    );
    token = extractToken(html) || extractToken(await openPage(pageUrl));
  }

  // Add the MAC to both 2.4 GHz (SSID-1) and 5 GHz (SSID-5)
  for (const ssid of ['SSID-1', 'SSID-5']) {
    const alreadyBlocked = html.toUpperCase().includes(upperMac) && html.includes(ssid);
    if (alreadyBlocked) continue;

    html = await sendAction(
      `/html/bbsp/wlanmacfilter/add.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=${reqFile}`,
      {
        'x.SourceMACAddress': upperMac,
        'x.DeviceName': deviceName.slice(0, 30),
        'x.SSIDName': ssid,
      },
      token
    );
    token = extractToken(html) || extractToken(await openPage(pageUrl));
  }

  return { blocked: true, mac: upperMac };
}

// TASK 3: Unblock a Wi-Fi device by MAC
export async function unblockDevice(mac) {
  const upperMac = mac.trim().toUpperCase();
  const pageUrl = '/html/bbsp/wlanmacfilter/wlanmacfilter.asp';
  const reqFile = 'html/bbsp/wlanmacfilter/wlanmacfilter.asp';

  const html = await openPage(pageUrl);
  const token = extractToken(html);

  // Find all rule domains belonging to this MAC
  const toDelete = {};
  for (const m of html.matchAll(/new\s+stMacFilter\(([^)]+)\)/g)) {
    const a = parseArgs(m[1]);
    if (a.length >= 4 && a[3].toUpperCase() === upperMac) {
      toDelete[a[0]] = ''; // e.g. InternetGatewayDevice.X_HW_Security.WLANMacFilter.1=
    }
  }

  if (Object.keys(toDelete).length === 0) return { unblocked: true, note: 'Not blocked' };

  await sendAction(
    `/html/bbsp/wlanmacfilter/del.cgi?RequestFile=${reqFile}`,
    toDelete,
    token
  );
  return { unblocked: true, mac: upperMac };
}

// TASK 4: Read currently blocked websites & bound devices (Parental Control)
export async function getBlockedSites() {
  const html = await openPage('/html/bbsp/common/parentalctrlinfo.asp');

  const boundDevices = [];
  for (const m of html.matchAll(/new\s+ChildListClass\(([^)]+)\)/g)) {
    const a = parseArgs(m[1]);
    if (a.length >= 4) boundDevices.push({ domain: a[0], mac: a[1].toUpperCase(), name: a[2] });
  }

  const blockedUrls = [];
  for (const m of html.matchAll(/new\s+UrlFilterUrlAddress\(([^)]+)\)/g)) {
    const a = parseArgs(m[1]);
    if (a.length >= 2) blockedUrls.push({ domain: a[0], url: a[1].toLowerCase() });
  }

  const enabled = /new\s+TemplatesList(?:Ex)?Class\([^,]+,[^,]+,[^,]+,"1"/.test(html);
  return { enabled, boundDevices, blockedUrls };
}

// TASK 5: Block websites (e.g. youtube.com) for a device MAC
export async function blockSites(mac, deviceName, urls = ['youtube.com', 'youtu.be', 'googlevideo.com']) {
  const upperMac = mac.trim().toUpperCase();
  const pageUrl = '/html/bbsp/parentalctrl/parentalctrlstatus_egypt.asp';
  const reqFile = 'html/bbsp/parentalctrl/parentalctrlstatus_egypt.asp';

  const state = await getBlockedSites();
  let token = extractToken(await openPage(pageUrl));

  // 1) Turn URL filter ON if it's currently off
  if (!state.enabled) {
    const res = await sendAction(
      `/html/bbsp/parentalctrl/set.cgi?x=InternetGatewayDevice.X_HW_Security.ParentalCtrl.Templates.1&RequestFile=${reqFile}`,
      { 'x.UrlFilterRight': '1' },
      token
    );
    token = extractToken(res) || extractToken(await openPage(pageUrl));
  }

  // 2) Bind the device MAC to Template 1 if not already bound
  const alreadyBound = state.boundDevices.some((d) => d.mac === upperMac);
  if (!alreadyBound) {
    const res = await sendAction(
      `/html/bbsp/parentalctrl/add.cgi?x=InternetGatewayDevice.X_HW_Security.ParentalCtrl.MAC&RequestFile=${reqFile}`,
      { 'x.MACAddress': upperMac, 'x.Description': deviceName.slice(0, 30), 'x.TemplateInst': '1' },
      token
    );
    token = extractToken(res) || extractToken(await openPage(pageUrl));
  }

  // 3) Add each domain (skipping ones already saved to avoid HTTP 403 duplicate error)
  const existing = new Set(state.blockedUrls.map((u) => u.url));
  for (const rawUrl of urls) {
    const cleanUrl = rawUrl.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '');
    if (!cleanUrl || existing.has(cleanUrl)) continue;

    const res = await sendAction(
      `/html/bbsp/parentalctrl/add.cgi?x=InternetGatewayDevice.X_HW_Security.ParentalCtrl.Templates.1.UrlFilter&RequestFile=${reqFile}`,
      { 'x.UrlAddress': cleanUrl },
      token
    );
    existing.add(cleanUrl);
    token = extractToken(res) || extractToken(await openPage(pageUrl));
  }

  return { mac: upperMac, blockedUrls: [...existing] };
}

// TASK 6: Remove site blocking from a device MAC (unbinds it from Template 1)
export async function unblockSitesForDevice(mac) {
  const upperMac = mac.trim().toUpperCase();
  const pageUrl = '/html/bbsp/parentalctrl/parentalctrlstatus_egypt.asp';
  const reqFile = 'html/bbsp/parentalctrl/parentalctrlstatus_egypt.asp';

  const state = await getBlockedSites();
  const token = extractToken(await openPage(pageUrl));

  const toDelete = {};
  for (const d of state.boundDevices) {
    if (d.mac === upperMac) toDelete[d.domain] = '';
  }

  if (Object.keys(toDelete).length === 0) return { unbound: true, note: 'Not bound' };

  await sendAction(
    `/html/bbsp/parentalctrl/del.cgi?RequestFile=${reqFile}`,
    toDelete,
    token
  );
  return { unbound: true, mac: upperMac };
}

// ============================================================================
// 5. COMMAND LINE DISPATCHER (Run directly via node router.mjs <command>)
// ============================================================================
import { pathToFileURL } from 'node:url';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [,, cmd, ...args] = process.argv;

  async function cli() {
    if (!cmd || cmd === 'help') {
      console.log(`
Router Control CLI:
  node router.mjs list                       List all devices
  node router.mjs block <MAC> [Name]         Block device by MAC
  node router.mjs unblock <MAC>              Unblock device by MAC
  node router.mjs sites                      Show blocked websites
  node router.mjs block-sites <MAC> <urls..> Block websites for a device
  node router.mjs unblock-sites <MAC>        Remove site blocking for a device
      `);
      return;
    }

    await login();

    if (cmd === 'list') {
      const devices = await getDevices();
      console.log(`\nConnected Devices (${devices.length}):`);
      devices.forEach((d, i) => {
        const dot = d.status === 'Online' ? '🟢' : '⚪';
        console.log(`  [${String(i+1).padStart(2)}] ${dot} ${(d.name || d.mac).padEnd(25)} | IP: ${d.ip.padEnd(15)} | MAC: ${d.mac} | Port: ${d.port}`);
      });
    } else if (cmd === 'block') {
      const [mac, name] = args;
      if (!mac) throw new Error('Usage: node router.mjs block <MAC> [Name]');
      console.log(`Blocking ${mac}...`);
      const res = await blockDevice(mac, name || 'Blocked');
      console.log('✅ Blocked successfully:', res);
    } else if (cmd === 'unblock') {
      const [mac] = args;
      if (!mac) throw new Error('Usage: node router.mjs unblock <MAC>');
      console.log(`Unblocking ${mac}...`);
      const res = await unblockDevice(mac);
      console.log('✅ Unblocked successfully:', res);
    } else if (cmd === 'sites') {
      const s = await getBlockedSites();
      console.log(`\nParental Control Status: ${s.enabled ? 'ACTIVE' : 'OFF'}`);
      console.log('Bound Devices:', s.boundDevices.map(d => `${d.name} (${d.mac})`).join(', ') || '(none)');
      console.log('Blocked Websites:', s.blockedUrls.map(u => u.url).join(', ') || '(none)');
    } else if (cmd === 'block-sites') {
      const [mac, ...urls] = args;
      if (!mac || urls.length === 0) throw new Error('Usage: node router.mjs block-sites <MAC> <urls...>');
      console.log(`Blocking sites for ${mac}:`, urls);
      const res = await blockSites(mac, 'Device', urls);
      console.log('✅ Sites blocked successfully:', res);
    } else if (cmd === 'unblock-sites') {
      const [mac] = args;
      if (!mac) throw new Error('Usage: node router.mjs unblock-sites <MAC>');
      console.log(`Unblocking sites for ${mac}...`);
      const res = await unblockSitesForDevice(mac);
      console.log('✅ Sites unblocked successfully:', res);
    } else {
      console.log(`Unknown command: ${cmd}. Run "node router.mjs help" for usage.`);
    }

    await logout();
  }

  cli().catch(err => {
    console.error('\n❌ Error:', err.message);
    process.exit(1);
  });
}

