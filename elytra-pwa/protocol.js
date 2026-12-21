/* ELYTRA - packet decoder + diagnosis. Must match elytra-firmware/protocol.py.
   Works in the browser (window.ElytraProtocol) and in Node (for tests). */
(function (root) {
  'use strict';

  var STATES = ['NOT_CALIBRATED', 'CALIBRATING', 'WARMING_UP', 'IDLE', 'GREEN', 'YELLOW', 'RED'];

  // dv: DataView of one notification. Returns null if the packet is not recognised.
  function decodePacket(dv) {
    if (!dv || dv.byteLength < 1) return null;
    var type = dv.getUint8(0);
    if (type === 1 && dv.byteLength >= 5) {
      return {
        type: 'sys',
        nRows: dv.getUint8(1),
        pressure: dv.getUint16(2, true) / 100,
        pressureFault: (dv.getUint8(4) & 1) === 1
      };
    }
    if (type === 2 && dv.byteLength >= 8) {
      var ratioRaw = dv.getUint16(3, true);
      return {
        type: 'row',
        idx: dv.getUint8(1),
        state: STATES[dv.getUint8(2)] || 'NOT_CALIBRATED',
        ratio: ratioRaw === 0xFFFF ? null : ratioRaw / 1000,
        flow: dv.getUint16(5, true) / 100,
        calPct: dv.getUint8(7)
      };
    }
    return null;
  }

  // Same rules as MultiDetector._diagnose in detector.py, but returns a level too.
  function diagnose(rows) {
    var i, names;
    var cal = rows.some(function (r) { return r.state === 'CALIBRATING'; });
    if (cal) {
      return { level: 'blue', title: 'Learning normal flow…',
               sub: 'Keep all laterals open and the water steady and clean.' };
    }
    var active = [];
    for (i = 0; i < rows.length; i++) {
      if (rows[i].state === 'GREEN' || rows[i].state === 'YELLOW' || rows[i].state === 'RED') active.push(i);
    }
    if (!active.length) {
      if (rows.length && rows.every(function (r) { return r.state === 'NOT_CALIBRATED'; })) {
        return { level: 'grey', title: 'Not calibrated yet',
                 sub: 'Run clean water through all laterals, then press Calibrate.' };
      }
      if (rows.some(function (r) { return r.state === 'WARMING_UP'; })) {
        return { level: 'grey', title: 'Warming up', sub: 'Collecting the first readings.' };
      }
      return { level: 'grey', title: 'Water is off', sub: 'Readings resume when irrigation starts.' };
    }
    var low = active.filter(function (k) { return rows[k].state !== 'GREEN'; });
    if (!low.length) {
      return { level: 'green', title: 'All laterals normal', sub: 'No clogging detected.' };
    }
    var level = low.some(function (k) { return rows[k].state === 'RED'; }) ? 'red' : 'yellow';
    names = low.map(function (k) { return k + 1; }).join(', ');
    if (active.length === 1) {
      return { level: level, title: 'Lateral ' + names + ' is low',
               sub: 'Only one lateral is running, so it cannot be compared with the others.' };
    }
    if (low.length * 2 > active.length) {
      return { level: level, title: 'Most laterals are low (' + names + ')',
               sub: 'Check the filter, inlet valve or pump first.' };
    }
    return { level: level, title: 'Lateral ' + names + ': clog or kink',
             sub: 'The other laterals are normal, so the problem is on that lateral. Flush it, then inspect it.' };
  }

  var api = { STATES: STATES, decodePacket: decodePacket, diagnose: diagnose };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ElytraProtocol = api;
})(typeof self !== 'undefined' ? self : this);
