import { parseJsArgs } from './session.mjs';

let cachedDsl = null;
let cachedDslAt = 0;

export async function getDslInfo(session) {
  if (cachedDsl && Date.now() - cachedDslAt <= 600000) {
    return cachedDsl;
  }
  const dslRes = await session.authedGet('/html/ssmp/deviceinfo/dslinfo.asp');
  let maxDownMbps = 36.9;
  let maxUpMbps = 4.1;
  let dslDownKbps = 36864;
  let dslUpKbps = 4095;
  const dslMatch = dslRes.body.match(/new DSLInfo\(([^)]+)\)/);
  if (dslMatch) {
    const a = parseJsArgs(dslMatch[1]);
    const upKbps = parseInt(a[2], 10);
    const downKbps = parseInt(a[3], 10);
    if (Number.isFinite(downKbps) && downKbps > 0) {
      dslDownKbps = downKbps;
      maxDownMbps = Number((downKbps / 1000).toFixed(1));
    }
    if (Number.isFinite(upKbps) && upKbps > 0) {
      dslUpKbps = upKbps;
      maxUpMbps = Number((upKbps / 1000).toFixed(1));
    }
  }
  cachedDsl = { maxDownMbps, maxUpMbps, dslDownKbps, dslUpKbps };
  cachedDslAt = Date.now();
  return cachedDsl;
}

export async function getDevicesAndStats(session) {
  const devRes = await session.authedGet('/html/bbsp/common/GetLanUserDevInfo.asp');
  const assocRes = await session.request('/html/amp/wlaninfo/getassociateddeviceinfo.asp', 'POST', '', { timeoutMs: 20000 });
  const wanRes = await session.authedGet('/html/bbsp/waninfo/waninfo_tedata.asp');
  const dsl = await getDslInfo(session);

  const assocMap = new Map();
  for (const m of assocRes.body.matchAll(/new stAssociatedDevice\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    if (a.length < 10) continue;
    const mac = (a[1] || '').toUpperCase();
    if (!mac || mac === '0') continue;
    assocMap.set(mac, {
      uptimeSec: parseInt(a[2], 10) || 0,
      rxRateMbps: parseInt(a[3], 10) || 0,
      txRateMbps: parseInt(a[4], 10) || 0,
      rssiDbm: parseInt(a[5], 10) || null,
      workingMode: a[9] || '',
    });
  }

  let wanRxBytes = 0;
  let wanTxBytes = 0;
  for (const m of wanRes.body.matchAll(/new WANStats\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    if (a.length < 7) continue;
    wanTxBytes += Number(a[2]) || 0;
    wanRxBytes += Number(a[6]) || 0;
  }

  const devMap = new Map();
  for (const m of devRes.body.matchAll(/new USERDevice\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    if (a.length < 10) continue;
    const mac = (a[2] || '').toUpperCase();
    devMap.set(mac, {
      domain: a[0],
      ip: a[1],
      mac,
      port: a[3],
      ipType: a[4],
      devType: a[5],
      status: a[6],
      portType: a[7],
      leaseTime: a[8],
      hostName: a[9] || '--',
    });
  }

  return {
    rawDevices: [...devMap.values()],
    assocMap,
    wanStats: { rxBytes: wanRxBytes, txBytes: wanTxBytes, timestamp: Date.now() },
    dsl,
  };
}
