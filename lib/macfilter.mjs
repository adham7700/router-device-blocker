import { parseJsArgs } from './session.mjs';

export async function getMacFilters(session) {
  const wlanMacRes = await session.authedGet('/html/bbsp/wlanmacfilter/wlanmacfilter.asp');
  const lanMacRes = await session.authedGet('/html/bbsp/macfilter/macfilter.asp');

  const wlanEnabled = wlanMacRes.body.match(/var\s+enableFilter\s*=\s*['"]?(\d+)['"]?/)?.[1] === '1';
  const wlanMode = wlanMacRes.body.match(/var\s+Mode\s*=\s*['"]?(\d+)['"]?/)?.[1] ?? '0';
  const wlanToken = session.extractOntToken(wlanMacRes.body) || session.token;
  const wlanRules = [];
  const wlanSrc = wlanMacRes.body.match(/var\s+MacFilterSrc\s*=\s*new\s+Array\(([\s\S]*?)\);/)?.[1] || '';
  for (const m of wlanSrc.matchAll(/new\s+stMacFilter\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    wlanRules.push({
      type: 'WIFI',
      domain: a[0],
      ssidName: a[1],
      deviceName: a[2],
      mac: (a[3] || '').toUpperCase(),
    });
  }

  const lanEnabled = lanMacRes.body.match(/var\s+enableFilter\s*=\s*['"]?(\d+)['"]?/)?.[1] === '1';
  const lanMode = lanMacRes.body.match(/var\s+Mode\s*=\s*['"]?(\d+)['"]?/)?.[1] ?? '0';
  const lanToken = session.extractOntToken(lanMacRes.body) || session.token;
  const lanRules = [];
  const lanSrc = lanMacRes.body.match(/var\s+MacFilter\s*=\s*new\s+Array\(([\s\S]*?)\);/)?.[1] || '';
  for (const m of lanSrc.matchAll(/new\s+stMacFilter\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    lanRules.push({
      type: 'LAN',
      domain: a[0],
      mac: (a[1] || '').toUpperCase(),
      deviceName: a[2],
    });
  }

  return { wlanEnabled, wlanMode, wlanRules, wlanToken, lanEnabled, lanMode, lanRules, lanToken };
}

export async function blockDevice(session, { mac, port = 'SSID1', portType = 'WIFI', deviceName = '' }) {
  const upperMac = mac.trim().toUpperCase();
  const filters = await getMacFilters(session);
  const cleanName = (deviceName && deviceName !== '--' ? deviceName : upperMac)
    .replace(/[^a-zA-Z0-9 _.-]/g, '')
    .slice(0, 31) || upperMac;

  if (portType.toUpperCase() === 'WIFI') {
    if (filters.wlanMode !== '0') {
      throw new Error('Router Wi-Fi MAC Filter is in Whitelist mode. Refusing to modify.');
    }
    const freshPage = await session.authedGet('/html/bbsp/wlanmacfilter/wlanmacfilter.asp');
    let token = session.extractOntToken(freshPage.body) || filters.wlanToken;

    if (!filters.wlanEnabled) {
      const enableBody = new URLSearchParams({
        'x.WlanMacFilterRight': '1',
        'x.WlanMacFilterPolicy': '0',
        'x.X_HW_Token': token,
      }).toString();
      const res = await session.authedPost(
        '/html/bbsp/wlanmacfilter/set.cgi?x=InternetGatewayDevice.X_HW_Security&RequestFile=html/bbsp/wlanmacfilter/wlanmacfilter.asp',
        enableBody
      );
      session.assertCgiOk(res, 'Enable Wi-Fi MAC filter');
      token = await session.nextToken(res.body, '/html/bbsp/wlanmacfilter/wlanmacfilter.asp');
    }

    const ssidNum = (port.match(/(\d+)$/) || [, '1'])[1];
    const targetSsids = [...new Set([`SSID-${ssidNum}`, 'SSID-1', 'SSID-5'])];

    for (const ssidName of targetSsids) {
      const already = filters.wlanRules.some(
        (r) => r.mac === upperMac && r.ssidName.toUpperCase() === ssidName.toUpperCase()
      );
      if (already) continue;

      const addBody = new URLSearchParams({
        'x.SourceMACAddress': upperMac,
        'x.DeviceName': cleanName,
        'x.SSIDName': ssidName,
        'x.X_HW_Token': token,
      }).toString();
      const addRes = await session.authedPost(
        '/html/bbsp/wlanmacfilter/add.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=html/bbsp/wlanmacfilter/wlanmacfilter.asp',
        addBody
      );
      session.assertCgiOk(addRes, `Block ${upperMac} on ${ssidName}`);
      token = await session.nextToken(addRes.body, '/html/bbsp/wlanmacfilter/wlanmacfilter.asp');
    }
  } else {
    if (filters.lanMode !== '0') {
      throw new Error('Router LAN MAC Filter is in Whitelist mode. Refusing to modify.');
    }
    const freshPage = await session.authedGet('/html/bbsp/macfilter/macfilter.asp');
    let token = session.extractOntToken(freshPage.body) || filters.lanToken;
    if (!filters.lanEnabled) {
      const enableBody = new URLSearchParams({
        'x.MacFilterRight': '1',
        'x.MacFilterPolicy': '0',
        'x.X_HW_Token': token,
      }).toString();
      const res = await session.authedPost(
        '/html/bbsp/macfilter/set.cgi?x=InternetGatewayDevice.X_HW_Security&RequestFile=html/bbsp/macfilter/macfilter.asp',
        enableBody
      );
      session.assertCgiOk(res, 'Enable LAN MAC filter');
      token = await session.nextToken(res.body, '/html/bbsp/macfilter/macfilter.asp');
    }
    const already = filters.lanRules.some((r) => r.mac === upperMac);
    if (!already) {
      const addBody = new URLSearchParams({
        'x.SourceMACAddress': upperMac,
        'x.DeviceAlias': cleanName,
        'x.X_HW_Token': token,
      }).toString();
      const addRes = await session.authedPost(
        '/html/bbsp/macfilter/add.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=html/bbsp/macfilter/macfilter.asp',
        addBody
      );
      session.assertCgiOk(addRes, `Block LAN ${upperMac}`);
    }
  }

  const verify = await getMacFilters(session);
  const ok =
    verify.wlanRules.some((r) => r.mac === upperMac) ||
    verify.lanRules.some((r) => r.mac === upperMac);
  session.log(ok ? 'ok' : 'error', 'verifyMacBlock', `${upperMac} present=${ok}`);
  if (!ok) {
    throw new Error(`Router accepted POST but ${upperMac} did not appear in MAC filter list.`);
  }
}

export async function unblockDevice(session, { mac }) {
  const normMac = mac.trim().toUpperCase();
  const filters = await getMacFilters(session);

  const wlanMatches = filters.wlanRules.filter((r) => r.mac === normMac);
  if (wlanMatches.length > 0) {
    const freshPage = await session.authedGet('/html/bbsp/wlanmacfilter/wlanmacfilter.asp');
    const token = session.extractOntToken(freshPage.body) || filters.wlanToken;
    const params = new URLSearchParams();
    for (const r of wlanMatches) params.append(r.domain, '');
    params.append('x.X_HW_Token', token);
    const res = await session.authedPost(
      '/html/bbsp/wlanmacfilter/del.cgi?x=InternetGatewayDevice.X_HW_Security.WLANMacFilter&RequestFile=html/bbsp/wlanmacfilter/wlanmacfilter.asp',
      params.toString()
    );
    session.assertCgiOk(res, `Unblock Wi-Fi ${normMac}`);
  }

  const lanMatches = filters.lanRules.filter((r) => r.mac === normMac);
  if (lanMatches.length > 0) {
    const freshPage = await session.authedGet('/html/bbsp/macfilter/macfilter.asp');
    const token = session.extractOntToken(freshPage.body) || filters.lanToken;
    const params = new URLSearchParams();
    for (const r of lanMatches) params.append(r.domain, '');
    params.append('x.X_HW_Token', token);
    const res = await session.authedPost(
      '/html/bbsp/macfilter/del.cgi?x=InternetGatewayDevice.X_HW_Security.MacFilter&RequestFile=html/bbsp/macfilter/macfilter.asp',
      params.toString()
    );
    session.assertCgiOk(res, `Unblock LAN ${normMac}`);
  }
}
