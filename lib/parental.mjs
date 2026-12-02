import { parseJsArgs } from './session.mjs';

const STATUS_PAGE = '/html/bbsp/parentalctrl/parentalctrlstatus_egypt.asp';
const REQ_FILE = 'html/bbsp/parentalctrl/parentalctrlstatus_egypt.asp';

export function normalizeDomain(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^https?:\/\//, '');
  s = s.replace(/^www\./, '');
  s = s.split(/[/?#]/)[0];
  s = s.split(':')[0];
  s = s.replace(/[^a-z0-9.-]/g, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return '';
  return s;
}

export async function getParentalState(session) {
  const pcInfoRes = await session.authedGet('/html/bbsp/common/parentalctrlinfo.asp');
  const pcPageRes = await session.authedGet(STATUS_PAGE);
  const pcToken = session.extractOntToken(pcPageRes.body) || session.token;

  const pcMacBindings = [];
  const childSrc = pcInfoRes.body.match(/var\s+ChildListArray\s*=\s*new\s+Array\(([\s\S]*?)\);/)?.[1] || '';
  for (const m of childSrc.matchAll(/new\s+ChildListClass\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    if (a.length < 4) continue;
    pcMacBindings.push({
      domain: a[0],
      mac: (a[1] || '').toUpperCase(),
      description: a[2],
      templateInst: a[3],
    });
  }

  const pcBlockedUrls = [];
  for (const m of pcInfoRes.body.matchAll(/new\s+(?:UrlFilterUrlAddress|UrlValueClass)\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    if (a.length >= 2) pcBlockedUrls.push({ domain: a[0], url: a[1] });
  }

  const pcUrlFilterRight =
    pcInfoRes.body.match(/new\s+TemplatesList(?:Ex)?Class\([^,]+,[^,]+,[^,]+,"(\d+)"/)?.[1] === '1';

  return { pcMacBindings, pcBlockedUrls, pcUrlFilterRight, pcToken };
}

export async function setUrlBlock(session, { mac, deviceName = '', urls = ['youtube.com', 'youtu.be', 'googlevideo.com'] }) {
  const upperMac = mac.trim().toUpperCase();
  const cleanName = (deviceName && deviceName !== '--' ? deviceName : upperMac)
    .replace(/[^a-zA-Z0-9 _.-]/g, '')
    .slice(0, 31) || upperMac;

  const cleanUrls = [...new Set(urls.map(normalizeDomain).filter(Boolean))];
  if (!cleanUrls.length) throw new Error('Enter at least one valid domain (e.g. youtube.com).');

  session.log('run', 'setUrlBlock', `MAC=${upperMac} urls=${cleanUrls.join(',')}`);
  const pc = await getParentalState(session);
  let pcToken = pc.pcToken;

  if (!pc.pcUrlFilterRight) {
    const enableBody = new URLSearchParams({
      'x.UrlFilterRight': '1',
      'x.X_HW_Token': pcToken,
    }).toString();
    const res = await session.authedPost(
      `/html/bbsp/parentalctrl/set.cgi?x=InternetGatewayDevice.X_HW_Security.ParentalCtrl.Templates.1&RequestFile=${REQ_FILE}`,
      enableBody
    );
    session.assertCgiOk(res, 'Enable URL filter');
    session.log('ok', 'enableUrlFilter', 'Templates.1 UrlFilterRight=1');
    pcToken = await session.nextToken(res.body, STATUS_PAGE);
  }

  const alreadyBound = pc.pcMacBindings.some((b) => b.mac === upperMac);
  if (!alreadyBound) {
    if (pc.pcMacBindings.length >= 8) {
      throw new Error('Parental Control supports a maximum of 8 bound devices.');
    }
    const bindBody = new URLSearchParams({
      'x.MACAddress': upperMac,
      'x.Description': cleanName,
      'x.TemplateInst': '1',
      'x.X_HW_Token': pcToken,
    }).toString();
    const res = await session.authedPost(
      `/html/bbsp/parentalctrl/add.cgi?x=InternetGatewayDevice.X_HW_Security.ParentalCtrl.MAC&RequestFile=${REQ_FILE}`,
      bindBody
    );
    session.assertCgiOk(res, `Bind ${upperMac} to ParentalCtrl`);
    session.log('ok', 'bindMacToTemplate1', upperMac);
    pcToken = await session.nextToken(res.body, STATUS_PAGE);
  }

  const existingSet = new Set(pc.pcBlockedUrls.map((x) => normalizeDomain(x.url)));
  const failed = [];

  for (const u of cleanUrls) {
    if (existingSet.has(u)) continue;
    try {
      const urlBody = `x.UrlAddress=${encodeURIComponent(u)}&x.X_HW_Token=${encodeURIComponent(pcToken)}`;
      const res = await session.authedPost(
        `/html/bbsp/parentalctrl/add.cgi?x=InternetGatewayDevice.X_HW_Security.ParentalCtrl.Templates.1.UrlFilter&RequestFile=${REQ_FILE}`,
        urlBody
      );
      session.assertCgiOk(res, `Block URL ${u}`);
      session.log('ok', 'addUrlFilter', u);
      existingSet.add(u);
      pcToken = await session.nextToken(res.body, STATUS_PAGE);
    } catch (err) {
      failed.push(`${u} (${err.message})`);
      session.log('error', 'addUrlFilter', `${u} -> ${err.message}`);
      pcToken = await session.nextToken('', STATUS_PAGE);
    }
  }

  const verify = await getParentalState(session);
  const boundNow = verify.pcMacBindings.some((b) => b.mac === upperMac);
  const savedSet = new Set(verify.pcBlockedUrls.map((x) => normalizeDomain(x.url)));
  const missing = cleanUrls.filter((u) => !savedSet.has(u));

  session.log(
    boundNow && missing.length === 0 ? 'ok' : 'error',
    'verifyUrlBlock',
    `bound=${boundNow}, saved=${cleanUrls.length - missing.length}/${cleanUrls.length}`
  );

  if (!boundNow) throw new Error(`Device ${upperMac} was not bound to Parental Control.`);
  if (missing.length > 0) {
    throw new Error(`Router did not save: ${missing.join(', ')}${failed.length ? ` | ${failed[0]}` : ''}`);
  }
}

export async function removeBlockedUrls(session, { urls = [] }) {
  const targets = new Set(urls.map(normalizeDomain).filter(Boolean));
  if (!targets.size) return;

  const pc = await getParentalState(session);
  const matches = pc.pcBlockedUrls.filter((x) => targets.has(normalizeDomain(x.url)));
  if (!matches.length) return;

  const pairs = matches.map((m) => `${m.domain}=`);
  pairs.push(`x.X_HW_Token=${encodeURIComponent(pc.pcToken)}`);
  const res = await session.authedPost(
    `/html/bbsp/parentalctrl/del.cgi?&RequestFile=${REQ_FILE}`,
    pairs.join('&')
  );
  session.assertCgiOk(res, `Remove blocked URL(s): ${[...targets].join(', ')}`);
  session.log('ok', 'removeBlockedUrls', `removed ${matches.length} domain(s) from shared Template 1`);
}

export async function clearUrlBlock(session, { mac }) {
  const upperMac = mac.trim().toUpperCase();
  const pc = await getParentalState(session);
  const bindings = pc.pcMacBindings.filter((b) => b.mac === upperMac);
  if (bindings.length > 0) {
    const params = new URLSearchParams();
    for (const b of bindings) params.append(b.domain, '');
    params.append('x.X_HW_Token', pc.pcToken);
    const res = await session.authedPost(
      `/html/bbsp/parentalctrl/del.cgi?RequestFile=${REQ_FILE}`,
      params.toString()
    );
    session.assertCgiOk(res, `Unbind ${upperMac} from ParentalCtrl`);
    session.log('ok', 'clearUrlBlock', `unbound ${upperMac}`);
  }
}