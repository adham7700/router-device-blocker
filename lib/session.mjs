import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const unhex = (s) =>
  s.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

export function parseJsArgs(argStr) {
  const args = [];
  let cur = '';
  let inQuote = false;
  let quoteChar = '';
  let hadQuote = false;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (inQuote) {
      if (ch === '\\' && i + 1 < argStr.length) {
        cur += ch + argStr[++i];
      } else if (ch === quoteChar) {
        inQuote = false;
        hadQuote = true;
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"' || ch === "'") {
        inQuote = true;
        quoteChar = ch;
      } else if (ch === ',') {
        args.push(unhex(cur.trim()));
        cur = '';
        hadQuote = false;
      } else {
        cur += ch;
      }
    }
  }
  if (cur.trim() !== '' || hadQuote || argStr.trim().endsWith(',')) {
    args.push(unhex(cur.trim()));
  }
  return args;
}

export class RouterSession {
  constructor({ host = '192.168.1.1', username = 'admin', password = '', onStep = null, mock = false } = {}) {
    this.host = host;
    this.username = username;
    this.password = password;
    this.onStep = onStep;
    this.mock = mock;
    this.cookies = ['Cookie=body:Language:english:id=-1; sid=mock_sid'];
    this.token = 'mock_token_1234567890abcdef1234567890abcdef';
    this.loggedIn = mock;
    this.mockState = {
      blockedMacs: new Set(),
      speedLimits: new Map(),
      urlBlocks: new Set(),
    };
  }

  log(status, fnName, detail = '') {
    if (this.onStep) this.onStep({ status, fnName, detail });
  }

  _mockGet(urlPath) {
    const cleanPath = urlPath.split('?')[0].replace(/^\//, '');
    const dumpFile = path.resolve(__dirname, '..', 'router-dump', cleanPath);
    if (fs.existsSync(dumpFile) && !fs.statSync(dumpFile).isDirectory()) {
      let body = fs.readFileSync(dumpFile, 'utf8');

      if (cleanPath.includes('wlanmacfilter.asp') || cleanPath.includes('macfilter.asp')) {
        if (this.mockState.blockedMacs.size > 0) {
          const extraRules = Array.from(this.mockState.blockedMacs)
            .map((mac, i) => `new stMacFilter("Domain.mock.${i}", "SSID1", "MockDevice", "${mac}")`)
            .join(',\n');
          body = body.replace(/var\s+MacFilterSrc\s*=\s*new\s+Array\(([\s\S]*?)\);/, (m, inner) => {
            return `var MacFilterSrc = new Array(${inner ? inner + ',' : ''}\n${extraRules});`;
          });
        }
      }

      if (cleanPath.includes('qosconfig.asp')) {
        if (this.mockState.qosRules.length > 0) {
          const extraRules = this.mockState.qosRules
            .map(
              (r) =>
                `new QosSmartItem("${r.domain}","${r.direction}","${r.classInterface}","","","","","\\x2d1","${r.destPort}","\\x2d1","${r.srcPort}","\\x2d1","\\x2d1","\\x2d1","\\x2d1","${r.queue}","${r.policerId}","${r.srcMac}","${r.destMac}")`
            )
            .join(',');
          body = body.replace('var QosSmartList = new Array(', `var QosSmartList = new Array(${extraRules},`);
        }
        if (this.mockState.policers.length > 0) {
          const extraPols = this.mockState.policers
            .map(
              (p) =>
                `new QosSmartRateItem("InternetGatewayDevice.QueueManagement.Policer.${p.id}","${p.peakRate}","${p.peakRate}","1")`
            )
            .join(',');
          body = body.replace('var QosSmartRate = new Array(', `var QosSmartRate = new Array(${extraPols},`);
        }
      }

      return { status: 200, headers: {}, body };
    }

    if (cleanPath.includes('getassociateddeviceinfo.asp')) {
      return {
        status: 200,
        headers: {},
        body: `new Array(
          new stAssociatedDevice("Domain.1", "D0:20:20:8E:74:64", "4520", "72", "72", "-52", "0", "0", "0", "11n"),
          new stAssociatedDevice("Domain.2", "40:4E:36:7B:A2:11", "1240", "150", "150", "-48", "0", "0", "0", "11ac")
        );`,
      };
    }

    if (cleanPath.includes('GetRandCount.asp') || cleanPath.includes('GetRandToken.asp')) {
      return { status: 200, headers: {}, body: 'mock_token_1234567890abcdef1234567890abcdef' };
    }

    return { status: 200, headers: {}, body: 'OK' };
  }

  _mockPost(urlPath, body) {
    const params = new URLSearchParams(String(body || ''));
    if (!this.mockState.qosRules) this.mockState.qosRules = [];
    if (!this.mockState.policers) this.mockState.policers = [];

    if (urlPath.includes('wlanmacfilter/add.cgi') || urlPath.includes('macfilter/add.cgi')) {
      const mac = params.get('x.SourceMACAddress') || params.get('y.SourceMACAddress') || params.get('x.MACAddress');
      if (mac) this.mockState.blockedMacs.add(mac.toUpperCase());
    } else if (urlPath.includes('wlanmacfilter/del.cgi') || urlPath.includes('macfilter/del.cgi')) {
      this.mockState.blockedMacs.clear();
    } else if (urlPath.includes('qosconfig/add.cgi')) {
      if (urlPath.includes('InternetGatewayDevice.QueueManagement.Classification')) {
        const destMac = (params.get('x.DestMACAddress') || '').toUpperCase();
        const srcMac = (params.get('x.SourceMACAddress') || '').toUpperCase();
        const polId = params.get('x.ClassPolicer') || '-1';
        const queue = params.get('x.ClassQueue') || '-1';
        const direction = params.get('x.X_HW_Dircetion') || 'inbound';
        const iface = params.get('x.ClassInterface') || 'ALLLAN';
        const srcPort = params.get('x.SourcePort') || '-1';
        const destPort = params.get('x.DestPort') || '-1';
        this.mockState.qosRules.push({
          domain: `InternetGatewayDevice.QueueManagement.Classification.mock.${this.mockState.qosRules.length + 10}`,
          direction,
          classInterface: iface,
          protocol: params.get('x.Protocol') || '-1',
          srcPort,
          destPort,
          queue,
          policerId: polId,
          srcMac,
          destMac,
        });
      } else if (urlPath.includes('InternetGatewayDevice.QueueManagement.Policer')) {
        const peakRate = Number(params.get('y.PeakRate') || 2000000);
        const pId = String(this.mockState.policers.length + 10);
        this.mockState.policers.push({ id: pId, peakRate });
      }
    } else if (urlPath.includes('qosconfig/del.cgi')) {
      this.mockState.qosRules = [];
    }

    this.log('ok', `[MOCK] POST ${urlPath.split('?')[0]}`, `Simulated success | Payload: ${String(body).slice(0, 100)}`);
    return { status: 200, headers: {}, body: 'errCode=0' };
  }

  async request(urlPath, method = 'GET', body = null, { timeoutMs = 25000, retries = 2 } = {}) {
    if (this.mock) {
      if (method === 'POST') return this._mockPost(urlPath, body);
      return this._mockGet(urlPath);
    }
    try {
      return await this._requestOnce(urlPath, method, body, timeoutMs);
    } catch (err) {
      if (retries > 0 && /socket|TLS|ECONNRESET|ECONNABORTED|EPIPE|timeout|hang up/i.test(err.message || '')) {
        await sleep(350);
        return this.request(urlPath, method, body, { timeoutMs, retries: retries - 1 });
      }
      throw err;
    }
  }

  _requestOnce(urlPath, method = 'GET', body = null, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const rfMatch = urlPath.match(/RequestFile=([^&]+)/);
      const referer = rfMatch ? `https://${this.host}/${rfMatch[1]}` : `https://${this.host}/`;
      const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
        Referer: referer,
        'X-Requested-With': 'XMLHttpRequest',
        Connection: 'close',
        Cookie: this.cookies.join('; '),
      };
      if (body !== null) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers['Content-Length'] = Buffer.byteLength(body);
      }

      const req = https.request(
        {
          hostname: this.host,
          port: 443,
          path: urlPath,
          method,
          agent: false,
          rejectUnauthorized: false,
          timeout: timeoutMs,
          headers,
        },
        (res) => {
          const setCookie = res.headers['set-cookie'];
          if (setCookie) {
            for (const sc of setCookie) {
              const pair = sc.split(';')[0];
              const name = pair.split('=')[0];
              this.cookies = this.cookies.filter((c) => !c.startsWith(name + '='));
              this.cookies.push(pair);
            }
          }
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        }
      );
      req.on('timeout', () => req.destroy(new Error('Router request timed out')));
      req.on('error', reject);
      if (body !== null) req.write(body);
      req.end();
    });
  }

  isSessionExpired(res) {
    if (!res) return true;
    return /login\.cgi|var\s+LockLeftTime|GetRandCount\.asp/i.test(res.body || '');
  }

  assertCgiOk(res, actionLabel) {
    if (!res) throw new Error(`${actionLabel}: empty router response`);
    if (res.status >= 400) {
      throw new Error(`${actionLabel}: router returned HTTP ${res.status}`);
    }
    const body = res.body || '';
    const errMatch = body.match(/errCode\s*=\s*['"]?([0-9a-fx]+)['"]?/i);
    if (errMatch && errMatch[1] !== '0' && errMatch[1] !== '0x0') {
      throw new Error(`${actionLabel}: router rejected command (errCode=${errMatch[1]})`);
    }
    if (this.isSessionExpired(res)) {
      this.loggedIn = false;
      throw new Error(`${actionLabel}: router session expired`);
    }
  }

  async login() {
    if (this.mock) {
      this.loggedIn = true;
      this.token = 'mock_token_1234567890abcdef1234567890abcdef';
      return;
    }
    this.loggedIn = false;
    this.cookies = ['Cookie=body:Language:english:id=-1'];
    const pre = await this.request('/', 'GET', null, { timeoutMs: 15000 });
    const lockMatch = pre.body.match(/var LockLeftTime = '(\d+)'/);
    const lockLeft = lockMatch ? parseInt(lockMatch[1], 10) : 0;
    if (lockLeft > 0) {
      throw new Error(`Router login is temporarily locked (${lockLeft}s remaining).`);
    }

    const randRes = await this.request('/asp/GetRandCount.asp', 'POST', '', { timeoutMs: 15000 });
    this.token = randRes.body.replace(/^\uFEFF/, '').trim();

    const pwB64 = Buffer.from(this.password, 'utf8').toString('base64');
    const form = new URLSearchParams({
      UserName: this.username,
      PassWord: pwB64,
      Language: 'english',
      'x.X_HW_Token': this.token,
    }).toString();

    const loginRes = await this.request('/login.cgi', 'POST', form, { timeoutMs: 15000 });
    const hasSid = this.cookies.some((c) => c.includes('sid='));
    if (!hasSid || !loginRes.body.includes('index.asp')) {
      throw new Error('Router login failed. Check credentials.');
    }
    this.loggedIn = true;
  }

  async ensureSession() {
    if (!this.loggedIn || !this.cookies.some((c) => c.includes('sid='))) {
      await this.login();
    }
  }

  async withSession(fn) {
    await this.ensureSession();
    try {
      return await fn();
    } catch (err) {
      if (/session expired|timeout|ECONNRESET|ECONNABORTED|EPIPE|socket|hang up/i.test(err.message || '')) {
        this.loggedIn = false;
        await sleep(300);
        await this.login();
        return await fn();
      }
      throw err;
    }
  }

  async authedGet(urlPath, timeoutMs = 20000) {
    let res = await this.request(urlPath, 'GET', null, { timeoutMs });
    if (this.isSessionExpired(res)) {
      await this.login();
      res = await this.request(urlPath, 'GET', null, { timeoutMs });
    }
    return res;
  }

  async authedPost(urlPath, body, timeoutMs = 35000) {
    const res = await this.request(urlPath, 'POST', body, { timeoutMs, retries: 1 });
    let snippet;
    if (res.status >= 400) {
      const errCode = (res.body || '').match(/ErrCode\s*=\s*['"]?([^'";\s]+)/i)?.[1];
      const errInfo = (res.body || '').match(/ErrInfo\s*=\s*([^;]+)/i)?.[1];
      const noHead = (res.body || '').replace(/<head[\s\S]*?<\/head>/i, '');
      const bodyTxt = noHead.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      snippet = errCode ? `ErrCode=${errCode}` : errInfo ? `ErrInfo=${errInfo.trim()}` : bodyTxt.slice(0, 400);
    } else {
      snippet = (res.body || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    }
    this.log(res.status >= 400 ? 'error' : 'ok', `POST ${urlPath.split('?')[0]}`, `HTTP ${res.status} | ${snippet}`);
    return res;
  }

  extractOntToken(html) {
    if (!html) return null;
    const m =
      html.match(/id="hwonttoken"[^>]*value="([^"]+)"/i) ||
      html.match(/value="([^"]+)"[^>]*id="hwonttoken"/i) ||
      html.match(/name="onttoken"[^>]*value="([^"]+)"/i) ||
      html.match(/value="([0-9a-f]{32,})"/i);
    if (m) {
      this.token = m[1];
      return m[1];
    }
    return null;
  }

  async nextToken(resBody, fallbackPath = null) {
    const inline = this.extractOntToken(resBody);
    if (inline) return inline;
    if (fallbackPath) {
      const page = await this.authedGet(fallbackPath);
      const fromPage = this.extractOntToken(page.body);
      if (fromPage) return fromPage;
    }
    const tokRes = await this.request('/html/ssmp/common/GetRandToken.asp', 'POST', '', { timeoutMs: 15000 }).catch(() => null);
    const cleaned = tokRes?.body?.replace(/^\uFEFF/, '').trim();
    if (cleaned && /^[0-9a-f]{16,}$/i.test(cleaned)) {
      this.token = cleaned;
      return cleaned;
    }
    return this.token;
  }
}