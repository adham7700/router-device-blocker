import { RouterSession } from './lib/session.mjs';
import { getDevicesAndStats, getDslInfo } from './lib/devices.mjs';
import { getMacFilters, blockDevice, unblockDevice } from './lib/macfilter.mjs';
import { getQosOnly, setSpeedLimit, setLowPriority, removeSpeedLimit } from './lib/qos.mjs';
import { getParentalState, setUrlBlock, clearUrlBlock } from './lib/parental.mjs';

export class HuaweiRouterClient {
  constructor(options = {}) {
    this.session = new RouterSession(options);
  }

  withSession(fn) {
    return this.session.withSession(fn);
  }

  async getDevicesAndFilters() {
    const [{ rawDevices, assocMap, wanStats, dsl }, macFilters, qos, pc] = [
      await getDevicesAndStats(this.session),
      await getMacFilters(this.session),
      await getQosOnly(this.session),
      await getParentalState(this.session),
    ];

    const blockedMacs = new Map();
    for (const r of [...macFilters.wlanRules, ...macFilters.lanRules]) {
      if (!blockedMacs.has(r.mac)) blockedMacs.set(r.mac, []);
      blockedMacs.get(r.mac).push(r);
    }

    const policerById = new Map(qos.policers.map((p) => [p.id, p]));
    const qosByMac = new Map();
    for (const r of qos.qosRules) {
      for (const mac of [r.srcMac, r.destMac]) {
        if (!mac) continue;
        if (!qosByMac.has(mac)) qosByMac.set(mac, []);
        qosByMac.get(mac).push(r);
      }
    }

    const devices = rawDevices.map((d) => {
      const rules = blockedMacs.get(d.mac) || [];
      const qRules = qosByMac.get(d.mac) || [];
      const downRule = qRules.find((q) => q.destMac === d.mac && (q.srcPort === '-1' || q.srcPort === ''));
      const upRule = qRules.find((q) => q.srcMac === d.mac && (q.srcPort === '-1' || q.srcPort === ''));
      const surfRule = qRules.find((q) => q.destMac === d.mac && (q.srcPort === '443' || q.srcPort === '80'));
      const downPolicer = downRule ? policerById.get(downRule.policerId) : null;
      const upPolicer = upRule ? policerById.get(upRule.policerId) : null;
      const surfPolicer = surfRule ? policerById.get(surfRule.policerId) : null;
      const activePolicer = downPolicer || upPolicer || surfPolicer;
      const pcBinding = pc.pcMacBindings.find((b) => b.mac === d.mac) || null;
      const urlBlocked = Boolean(pcBinding && pc.pcUrlFilterRight && pc.pcBlockedUrls.length > 0);
      return {
        ...d,
        wifiStats: assocMap.get(d.mac) || null,
        blocked: rules.length > 0,
        blockRules: rules,
        speedLimitMbps: activePolicer ? Number((activePolicer.peakRateBps / 1e6).toFixed(2)) : null,
        downLimitMbps: downPolicer && downPolicer.peakRateBps > 0 ? Number((downPolicer.peakRateBps / 1e6).toFixed(2)) : null,
        upLimitMbps: upPolicer && upPolicer.peakRateBps > 0 ? Number((upPolicer.peakRateBps / 1e6).toFixed(2)) : null,
        surfLimitMbps: surfPolicer && surfPolicer.peakRateBps > 0 ? Number((surfPolicer.peakRateBps / 1e6).toFixed(2)) : null,
        lowPriority: qRules.some((q) => q.queue === '0'),
        urlBlocked,
        blockedSites: urlBlocked ? pc.pcBlockedUrls.map((u) => u.url) : [],
        qosRules: qRules,
      };
    });

    return {
      devices,
      maxSpeedMbps: dsl.maxDownMbps,
      maxDownMbps: dsl.maxDownMbps,
      maxUpMbps: dsl.maxUpMbps,
      dslDownKbps: dsl.dslDownKbps,
      dslUpKbps: dsl.dslUpKbps,
      wanStats,
      filters: {
        ...macFilters,
        ...qos,
        ...pc,
      },
    };
  }

  async blockDevice(params) {
    await blockDevice(this.session, params);
    return this.getDevicesAndFilters();
  }

  async unblockDevice(params) {
    await unblockDevice(this.session, params);
    return this.getDevicesAndFilters();
  }

  async setSpeedLimit(params) {
    const dsl = await getDslInfo(this.session);
    await setSpeedLimit(this.session, dsl, params);
    return this.getDevicesAndFilters();
  }

  async setLowPriority(params) {
    const dsl = await getDslInfo(this.session);
    await setLowPriority(this.session, dsl, params);
    return this.getDevicesAndFilters();
  }

  async removeSpeedLimit(params) {
    await removeSpeedLimit(this.session, params);
    return this.getDevicesAndFilters();
  }

  async setUrlBlock(params) {
    await setUrlBlock(this.session, params);
    return this.getDevicesAndFilters();
  }

  async clearUrlBlock(params) {
    await clearUrlBlock(this.session, params);
    return this.getDevicesAndFilters();
  }
}
