import { parseJsArgs, sleep } from './session.mjs';

export function parseQosHtml(session, html) {
  const qosToken = session.extractOntToken(html) || session.token;
  const bandMatch = html.match(/new\s+QosSmartEnableInfo\(([^)]+)\)/);
  let qosEnabled = false;
  let qosBandUpKbps = 0;
  let qosBandDownKbps = 0;
  if (bandMatch) {
    const a = parseJsArgs(bandMatch[1]);
    qosEnabled = a[1] === '1';
    qosBandUpKbps = parseInt(a[2], 10) || 0;
    qosBandDownKbps = parseInt(a[3], 10) || 0;
  }

  const policers = [];
  const rateIdx = html.indexOf('var QosSmartRate');
  const bandIdx = html.indexOf('var QosSmartBandList');
  const rateSrc = rateIdx !== -1 ? html.slice(rateIdx, bandIdx !== -1 ? bandIdx : rateIdx + 2000) : '';
  for (const m of rateSrc.matchAll(/new\s+QosSmartRateItem\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    if (a.length < 4) continue;
    const id = a[0].split('.').pop();
    policers.push({
      domain: a[0],
      id,
      committedRateBps: Number(a[1]) || 0,
      peakRateBps: Number(a[2]) || 0,
      enable: a[3] === '1',
    });
  }

  const qosRules = [];
  const listIdx = html.indexOf('var QosSmartList');
  const classSrc = listIdx !== -1 ? html.slice(listIdx, rateIdx !== -1 ? rateIdx : listIdx + 5000) : '';
  for (const m of classSrc.matchAll(/new\s+QosSmartItem\(([^)]+)\)/g)) {
    const a = parseJsArgs(m[1]);
    if (a.length < 18) continue;
    qosRules.push({
      domain: a[0],
      direction: (a[1] || '').toLowerCase(),
      classInterface: a[2],
      protocol: a[7],
      destPort: a[8],
      srcPort: a[10],
      queue: a[15],
      policerId: a[16],
      srcMac: (a[17] || '').toUpperCase(),
      destMac: (a[18] || '').toUpperCase(),
    });
  }

  return { qosToken, qosEnabled, qosBandUpKbps, qosBandDownKbps, policers, qosRules };
}

export async function getQosOnly(session) {
  const qosRes = await session.authedGet('/html/bbsp/qosconfig/qosconfig.asp', 25000);
  return parseQosHtml(session, qosRes.body);
}

async function ensureQosBandwidth(session, qos, dslUpKbps, dslDownKbps) {
  if (qos.qosEnabled && qos.qosBandUpKbps > 0 && qos.qosBandDownKbps > 0) {
    return qos;
  }
  const bandBody = new URLSearchParams({
    'z.X_HW_Bandwidth': String(dslUpKbps),
    'z.X_HW_Down_Bandwidth': String(dslDownKbps),
    'x.X_HW_Token': qos.qosToken,
  }).toString();
  const res = await session.authedPost(
    '/html/bbsp/qosconfig/set.cgi?z=InternetGatewayDevice.QueueManagement&RequestFile=html/bbsp/qosconfig/qosconfig.asp',
    bandBody
  );
  session.assertCgiOk(res, 'Set QoS WAN bandwidth');
  return getQosOnly(session);
}

async function ensurePolicer(session, qos, mbps) {
  const rateMbps = Number(mbps);
  if (!Number.isFinite(rateMbps) || rateMbps <= 0) {
    throw new Error('Speed limit must be a positive number (in Mbps).');
  }
  const rateBps = Math.max(64000, Math.round(rateMbps * 1000) * 1000);
  const burstBytes = rateBps;

  let policer = qos.policers.find((p) => p.peakRateBps === rateBps && p.enable);
  if (!policer) {
    qos = await getQosOnly(session);
    const polParams = new URLSearchParams({
      'y.CommittedRate': String(rateBps),
      'y.CommittedBurstSize': String(burstBytes),
      'y.PeakRate': String(rateBps),
      'y.PeakBurstSize': String(burstBytes),
      'y.PolicerEnable': '1',
      'x.X_HW_Token': qos.qosToken,
    }).toString();
    const res = await session.authedPost(
      '/html/bbsp/qosconfig/add.cgi?y=InternetGatewayDevice.QueueManagement.Policer&RequestFile=html/bbsp/qosconfig/qosconfig.asp',
      polParams
    );
    session.assertCgiOk(res, `Create QoS Policer (${rateMbps} Mbps)`);
    qos = await getQosOnly(session);
    policer = qos.policers.find((p) => p.peakRateBps === rateBps && p.enable);
    if (!policer) {
      throw new Error(`Router did not save QoS Policer for ${rateMbps} Mbps.`);
    }
  }
  return { qos, policerId: String(policer.id) };
}

async function addSingleClassification(session, fields) {
  await sleep(300);
  const qos = await getQosOnly(session);
  const clsParams = new URLSearchParams({
    'x.X_HW_Dircetion': 'inbound',
    'x.ClassInterface': 'ALLLAN',
    'x.SourceMACAddress': '',
    'x.DestMACAddress': '',
    'x.DestIP': '',
    'x.DestMask': '',
    'x.SourceIP': '',
    'x.SourceMask': '',
    'x.Protocol': '-1',
    'x.DestPort': '-1',
    'x.DestPortRangeMax': '-1',
    'x.SourcePort': '-1',
    'x.SourcePortRangeMax': '-1',
    'x.DSCPMark': '-1',
    'x.EthernetPriorityMark': '-1',
    'x.X_HW_OutHardwareQueue': '0',
    'x.ClassPolicer': '-1',
    ...fields,
    'x.X_HW_Token': qos.qosToken,
  }).toString();
  const res = await session.authedPost(
    '/html/bbsp/qosconfig/add.cgi?x=InternetGatewayDevice.QueueManagement.Classification&RequestFile=html/bbsp/qosconfig/qosconfig.asp',
    clsParams
  );
  session.assertCgiOk(res, 'Add QoS classification rule');
  return getQosOnly(session);
}

export async function setSpeedLimit(session, dsl, { mac, mbps, downMbps, upMbps, surfMbps }) {
  const upperMac = mac.trim().toUpperCase();
  const down = downMbps ?? mbps;
  const up = upMbps ?? mbps;
  const surf = surfMbps;

  session.log('run', 'setSpeedLimit', `MAC=${upperMac} down=${down || '-'}M up=${up || '-'}M surf=${surf || '-'}M`);
  let qos = await getQosOnly(session);
  qos = await ensureQosBandwidth(session, qos, dsl.dslUpKbps || 4095, dsl.dslDownKbps || 36864);
  session.log('ok', 'ensureQosBandwidth', `qosEnabled=${qos.qosEnabled} up=${qos.qosBandUpKbps}k down=${qos.qosBandDownKbps}k`);

  const existing = qos.qosRules.filter((r) => r.srcMac === upperMac || r.destMac === upperMac);
  if (existing.length > 0) {
    const delParams = new URLSearchParams();
    for (const r of existing) delParams.append(r.domain, '');
    delParams.append('x.X_HW_Token', qos.qosToken);
    const delRes = await session.authedPost(
      '/html/bbsp/qosconfig/del.cgi?RequestFile=html/bbsp/qosconfig/qosconfig.asp',
      delParams.toString()
    );
    session.assertCgiOk(delRes, 'Clear old QoS rules');
    session.log('ok', 'clearOldQos', `removed ${existing.length} rule(s)`);
    qos = await getQosOnly(session);
  }

  let expectedDownPolicer = null;
  let expectedUpPolicer = null;
  if (down) {
    const res = await ensurePolicer(session, qos, down);
    expectedDownPolicer = res.policerId;
    session.log('ok', 'ensurePolicer(down)', `${down} Mbps -> Policer #${res.policerId}`);
    qos = await addSingleClassification(session, {
      'x.X_HW_Dircetion': 'inbound',
      'x.ClassInterface': 'ALLLAN',
      'x.DestMACAddress': upperMac,
      'x.ClassPolicer': res.policerId,
    });
    session.log('ok', 'addClassification(down)', `${upperMac} inbound DestMAC -> Policer #${res.policerId}`);
  }

  if (up) {
    try {
      const res = await ensurePolicer(session, qos, up);
      expectedUpPolicer = res.policerId;
      session.log('ok', 'ensurePolicer(up)', `${up} Mbps -> Policer #${res.policerId}`);
      qos = await addSingleClassification(session, {
        'x.X_HW_Dircetion': 'inbound',
        'x.ClassInterface': 'ALLLAN',
        'x.SourceMACAddress': upperMac,
        'x.ClassPolicer': res.policerId,
      });
      session.log('ok', 'addClassification(up)', `${upperMac} inbound SrcMAC -> Policer #${res.policerId}`);
    } catch (err) {
      if (!down) throw err;
      session.log('error', 'addClassification(up)', `skipped (${err.message})`);
    }
  }

  if (surf) {
    const res = await ensurePolicer(session, qos, surf);
    qos = res.qos;
    for (const port of ['80', '443']) {
      qos = await addSingleClassification(session, {
        'x.X_HW_Dircetion': 'inbound',
        'x.ClassInterface': 'ALLLAN',
        'x.DestMACAddress': upperMac,
        'x.Protocol': '6',
        'x.SourcePort': port,
        'x.SourcePortRangeMax': port,
        'x.ClassPolicer': res.policerId,
      });
    }
    session.log('ok', 'addClassification(surf)', `${upperMac} TCP 80/443 -> Policer #${res.policerId}`);
  }

  const verify = await getQosOnly(session);
  const applied = verify.qosRules.filter((r) => r.srcMac === upperMac || r.destMac === upperMac);
  const downOk = !expectedDownPolicer || applied.some((r) => r.destMac === upperMac && r.policerId === expectedDownPolicer);
  const upOk = !expectedUpPolicer || applied.some((r) => r.srcMac === upperMac && r.policerId === expectedUpPolicer);
  const summary = applied.map((r) => `${r.direction}:${r.classInterface || 'ANY'}:P${r.policerId}`).join(', ');
  session.log(downOk && upOk && applied.length > 0 ? 'ok' : 'error', 'verifyQosSaved', `${applied.length} rule(s) [${summary}] for ${upperMac}`);
  if (!downOk || !upOk || applied.length === 0) {
    throw new Error(`QoS rule verification failed for ${upperMac}`);
  }
}

export async function setLowPriority(session, dsl, { mac }) {
  const upperMac = mac.trim().toUpperCase();
  let qos = await getQosOnly(session);
  qos = await ensureQosBandwidth(session, qos, dsl.dslUpKbps || 4095, dsl.dslDownKbps || 36864);

  const existing = qos.qosRules.filter((r) => r.srcMac === upperMac || r.destMac === upperMac);
  if (existing.length > 0) {
    const delParams = new URLSearchParams();
    for (const r of existing) delParams.append(r.domain, '');
    delParams.append('x.X_HW_Token', qos.qosToken);
    const delRes = await session.authedPost(
      '/html/bbsp/qosconfig/del.cgi?RequestFile=html/bbsp/qosconfig/qosconfig.asp',
      delParams.toString()
    );
    session.assertCgiOk(delRes, 'Clear old QoS rules');
  }

  await addSingleClassification(session, {
    'x.X_HW_Dircetion': 'inbound',
    'x.ClassInterface': 'ALLLAN',
    'x.DestMACAddress': upperMac,
    'x.X_HW_OutHardwareQueue': '0',
    'x.ClassPolicer': '-1',
  });
  try {
    await addSingleClassification(session, {
      'x.X_HW_Dircetion': 'inbound',
      'x.ClassInterface': 'ALLLAN',
      'x.SourceMACAddress': upperMac,
      'x.X_HW_OutHardwareQueue': '0',
      'x.ClassPolicer': '-1',
    });
  } catch (err) {
    session.log('error', 'lowPriority(up)', `skipped (${err.message})`);
  }
}

export async function removeSpeedLimit(session, { mac }) {
  const upperMac = mac.trim().toUpperCase();
  const qos = await getQosOnly(session);
  const existing = qos.qosRules.filter((r) => r.srcMac === upperMac || r.destMac === upperMac);
  if (existing.length > 0) {
    const delParams = new URLSearchParams();
    for (const r of existing) delParams.append(r.domain, '');
    delParams.append('x.X_HW_Token', qos.qosToken);
    const res = await session.authedPost(
      '/html/bbsp/qosconfig/del.cgi?RequestFile=html/bbsp/qosconfig/qosconfig.asp',
      delParams.toString()
    );
    session.assertCgiOk(res, `Remove QoS rules for ${upperMac}`);
  }
}