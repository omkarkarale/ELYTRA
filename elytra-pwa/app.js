/* ELYTRA phone app: Bluetooth link, field map, per-lateral data, event log, demo mode. */
(function () {
  'use strict';

  var P = window.ElytraProtocol;

  // Must match elytra-firmware/ble.py
  var SERVICE = 'e1a7e000-5d1b-4f6c-9a3e-7c2b8d4f1a90';
  var DATA_CH = 'e1a7e001-5d1b-4f6c-9a3e-7c2b8d4f1a90';
  var CMD_CH = 'e1a7e002-5d1b-4f6c-9a3e-7c2b8d4f1a90';

  var COLORS = {
    GREEN: 'var(--green)', YELLOW: 'var(--yellow)', RED: 'var(--red)', CALIBRATING: 'var(--blue)',
    WARMING_UP: 'var(--grey)', IDLE: 'var(--grey)', NOT_CALIBRATED: 'var(--grey)'
  };
  var LABEL = {
    GREEN: 'Normal', YELLOW: 'Early warning', RED: 'Critical', CALIBRATING: 'Learning normal',
    WARMING_UP: 'Warming up', IDLE: 'Water off', NOT_CALIBRATED: 'Not calibrated'
  };
  var MAX_HIST = 900;       // about 15 minutes at one reading per second
  var MAX_SESSION = 20000;

  var S = {
    mode: 'idle',           // 'idle' | 'ble' | 'demo'
    n: 0, pressure: null, pressureFault: false,
    rows: [], hist: [], pHist: [], selected: 0, log: [], session: []
  };

  function $(id) { return document.getElementById(id); }
  function fmtFlow(x) { return x == null ? '–' : x.toFixed(2) + ' L/min'; }
  function fmtPct(r) { return r == null ? '–' : Math.round(r * 100) + '%'; }

  // ---------------------------------------------------------------- small UI helpers
  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg; t.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.style.display = 'none'; }, 3500);
  }
  function setStatus(text) { $('status').textContent = text; }

  function loadLog() {
    try { S.log = JSON.parse(localStorage.getItem('elytra.log') || '[]'); } catch (e) { S.log = []; }
  }
  function addLog(text) {
    S.log.unshift({ t: new Date().toLocaleString(), text: text });
    if (S.log.length > 200) S.log.length = 200;
    try { localStorage.setItem('elytra.log', JSON.stringify(S.log)); } catch (e) { /* storage may be blocked */ }
  }

  // ---------------------------------------------------------------- data in
  function setLaterals(n) {
    if (n === S.n) return;
    S.n = n;
    S.rows = []; S.hist = [];
    for (var i = 0; i < n; i++) {
      S.rows.push({ state: 'NOT_CALIBRATED', ratio: null, flow: 0, calPct: 0, seen: false });
      S.hist.push([]);
    }
    if (S.selected >= n) S.selected = 0;
  }

  function handlePacket(p) {
    if (!p) return;
    if (p.type === 'sys') {
      setLaterals(p.nRows);
      S.pressure = p.pressure;
      S.pressureFault = p.pressureFault;
      S.pHist.push(p.pressure);
      if (S.pHist.length > MAX_HIST) S.pHist.shift();
    } else if (p.type === 'row') {
      if (p.idx >= S.n) return;
      var r = S.rows[p.idx];
      if (r.seen && r.state !== p.state && p.state !== 'WARMING_UP' && r.state !== 'WARMING_UP') {
        addLog('Lateral ' + (p.idx + 1) + ': ' + LABEL[r.state] + ' → ' + LABEL[p.state]);
      }
      r.state = p.state; r.ratio = p.ratio; r.flow = p.flow; r.calPct = p.calPct; r.seen = true;
      var h = S.hist[p.idx];
      h.push({ ratio: p.ratio, flow: p.flow });
      if (h.length > MAX_HIST) h.shift();
    }
  }

  // ---------------------------------------------------------------- Bluetooth
  var bleDev = null, cmdChar = null, userDisc = false;

  async function bleSetup(dev) {
    var server = await dev.gatt.connect();
    var svc = await server.getPrimaryService(SERVICE);
    var data = await svc.getCharacteristic(DATA_CH);
    cmdChar = await svc.getCharacteristic(CMD_CH);
    data.addEventListener('characteristicvaluechanged', function (e) {
      try { handlePacket(P.decodePacket(e.target.value)); } catch (err) { console.warn(err); }
    });
    await data.startNotifications();
    S.mode = 'ble';
    setStatus('Connected: ' + (dev.name || 'ELYTRA'));
    addLog('Bluetooth connected');
    updateButtons();
  }

  async function connectBle() {
    try {
      var dev = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: 'ELYTRA' }],
        optionalServices: [SERVICE]
      });
      stopDemo();
      bleDev = dev; userDisc = false;
      dev.addEventListener('gattserverdisconnected', onBleLost);
      setStatus('Connecting…');
      await bleSetup(dev);
    } catch (e) {
      if (e && e.name === 'NotFoundError') { setStatus('Not connected'); return; }   // user closed the picker
      setStatus('Connection failed');
      toast('Bluetooth: ' + (e && e.message ? e.message : e));
    }
  }

  async function onBleLost() {
    if (userDisc) return;
    addLog('Bluetooth connection lost');
    for (var i = 1; i <= 8 && !userDisc; i++) {
      setStatus('Reconnecting (' + i + '/8)…');
      await new Promise(function (r) { setTimeout(r, 3000); });
      try { await bleSetup(bleDev); return; } catch (e) { /* try again */ }
    }
    if (!userDisc) { S.mode = 'idle'; setStatus('Disconnected'); updateButtons(); }
  }

  function disconnectBle() {
    userDisc = true;
    try { if (bleDev && bleDev.gatt.connected) bleDev.gatt.disconnect(); } catch (e) { /* ignore */ }
    cmdChar = null; S.mode = 'idle'; setStatus('Not connected'); addLog('Bluetooth disconnected');
    updateButtons();
  }

  async function sendCalibrate(row) {
    if (S.mode === 'demo') { demoCalibrate(row); addLog('Calibration started' + (row == null ? '' : ' for lateral ' + (row + 1))); return; }
    if (S.mode !== 'ble' || !cmdChar) { toast('Connect to the controller first.'); return; }
    var buf = new Uint8Array([1, row == null ? 255 : row]);
    try {
      if (cmdChar.writeValueWithResponse) await cmdChar.writeValueWithResponse(buf);
      else await cmdChar.writeValue(buf);
      addLog('Calibration started' + (row == null ? '' : ' for lateral ' + (row + 1)));
    } catch (e) {
      toast('Could not send command: ' + (e && e.message ? e.message : e));
    }
  }

  // ---------------------------------------------------------------- demo mode (no hardware)
  var DEMO_CAL = 10;
  var demo = { timer: null, clog: [], pump: 0.5, gain: [1.0, 0.95, 1.06, 1.02],
               base: [], calLeft: [], calSum: [], calN: [], win: [], cur: [], pend: [], cnt: [] };

  function mean(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return a.length ? s / a.length : 0; }

  function demoCalibrate(i) {
    for (var k = 0; k < S.n; k++) {
      if (i == null || i === k) {
        demo.calLeft[k] = DEMO_CAL; demo.calSum[k] = 0; demo.calN[k] = 0;
        demo.base[k] = null; demo.cur[k] = 'CALIBRATING'; demo.win[k] = [];
        demo.pend[k] = null; demo.cnt[k] = 0;
      }
    }
  }

  function demoTick() {
    var n = S.n, pSrc = 0.85 + demo.pump * 1.0, Pr = pSrc, k0 = 2.5 / Math.sqrt(1.2), qs = [], i, it;
    for (it = 0; it < 10; it++) {
      qs = [];
      for (i = 0; i < n; i++) qs.push(k0 * demo.gain[i] * Math.sqrt(Pr) * (1 - demo.clog[i]));
      Pr = pSrc - 0.02 * qs.reduce(function (a, b) { return a + b; }, 0);
    }
    qs = [];
    for (i = 0; i < n; i++) qs.push(k0 * demo.gain[i] * Math.sqrt(Pr) * (1 - demo.clog[i]));
    var Pm = Pr + (Math.random() - 0.5) * 0.02;
    handlePacket({ type: 'sys', nRows: n, pressure: Pm, pressureFault: false });

    for (i = 0; i < n; i++) {
      var q = qs[i] * (1 + (Math.random() - 0.5) * 0.08);
      var state, ratio = null, calPct = 0;
      if (q < 0.2) {                                   // valve closed: device reports water off
        demo.win[i] = []; demo.pend[i] = null; demo.cnt[i] = 0; demo.calLeft[i] = 0;
        state = demo.base[i] == null ? 'NOT_CALIBRATED' : 'IDLE';
        q = 0;
      } else {
        var w = demo.win[i];
        w.push(q / Math.sqrt(Pm)); if (w.length > 5) w.shift();
        var avg = mean(w);
        if (demo.calLeft[i] > 0) {
          demo.calLeft[i]--; demo.calSum[i] += avg; demo.calN[i]++;
          calPct = Math.round((DEMO_CAL - demo.calLeft[i]) / DEMO_CAL * 100);
          state = 'CALIBRATING';
          if (demo.calLeft[i] === 0) {
            demo.base[i] = demo.calSum[i] / demo.calN[i]; demo.cur[i] = 'GREEN';
            state = 'GREEN'; ratio = avg / demo.base[i];
          }
        } else if (demo.base[i] == null) {
          state = 'NOT_CALIBRATED';
        } else {
          ratio = avg / demo.base[i];
          var cand = ratio < 0.8 ? 'RED' : ratio < 0.9 ? 'YELLOW' : 'GREEN';
          if (cand !== demo.cur[i]) {
            if (cand === demo.pend[i]) demo.cnt[i]++; else { demo.pend[i] = cand; demo.cnt[i] = 1; }
            if (demo.cnt[i] >= 3) { demo.cur[i] = cand; demo.pend[i] = null; demo.cnt[i] = 0; }
          } else { demo.pend[i] = null; demo.cnt[i] = 0; }
          state = demo.cur[i];
        }
      }
      handlePacket({ type: 'row', idx: i, state: state, ratio: ratio, flow: q, calPct: calPct });
    }
  }

  function buildDemoControls() {
    var h = '';
    for (var i = 0; i < S.n; i++) {
      h += '<div class="slider"><span>Lateral ' + (i + 1) + '</span>' +
           '<input type="range" min="0" max="100" value="0" data-clog="' + i + '">' +
           '<span id="clogv' + i + '">0%</span></div>';
    }
    h += '<div class="slider"><span>Pump</span><input type="range" min="0" max="100" value="50" id="pumpSlider">' +
         '<span id="pumpv">50%</span></div>';
    $('demoSliders').innerHTML = h;
  }

  function startDemo() {
    if (S.mode === 'ble') disconnectBle();
    stopDemo();
    S.mode = 'demo'; S.n = 0; S.pHist = [];
    setLaterals(4);
    demo.clog = [0, 0, 0, 0]; demo.pump = 0.5;
    demo.base = []; demo.calLeft = []; demo.calSum = []; demo.calN = [];
    demo.win = []; demo.cur = []; demo.pend = []; demo.cnt = [];
    for (var k = 0; k < 4; k++) {
      demo.base.push(null); demo.calLeft.push(0); demo.calSum.push(0); demo.calN.push(0);
      demo.win.push([]); demo.cur.push('NOT_CALIBRATED'); demo.pend.push(null); demo.cnt.push(0);
    }
    demoCalibrate(null);
    buildDemoControls();
    $('demoBox').hidden = false;
    demo.timer = setInterval(demoTick, 1000);
    setStatus('Demo (simulated)');
    addLog('Demo mode started');
    updateButtons();
  }

  function stopDemo() {
    if (demo.timer) { clearInterval(demo.timer); demo.timer = null; }
    $('demoBox').hidden = true;
    if (S.mode === 'demo') { S.mode = 'idle'; setStatus('Not connected'); }
    updateButtons();
  }

  // ---------------------------------------------------------------- drawing
  function spark(vals, o) {
    var w = 160, h = 36, v = vals.filter(function (x) { return x != null; }).slice(-(o.n || 120));
    if (v.length < 2) return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '"></svg>';
    var lo = o.min, hi = o.max, i;
    if (lo == null) {
      lo = Math.min.apply(null, v); hi = Math.max.apply(null, v);
      if (hi - lo < 0.05) { hi += 0.025; lo -= 0.025; }
    }
    function y(x) { x = Math.max(lo, Math.min(hi, x)); return (h - 2) - (x - lo) / (hi - lo) * (h - 4); }
    var pts = [];
    for (i = 0; i < v.length; i++) pts.push((i / (v.length - 1) * w).toFixed(1) + ',' + y(v[i]).toFixed(1));
    var s = '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">';
    (o.lines || []).forEach(function (L) {
      s += '<line x1="0" x2="' + w + '" y1="' + y(L).toFixed(1) + '" y2="' + y(L).toFixed(1) +
           '" stroke="var(--muted)" stroke-width=".6" stroke-dasharray="3 3"/>';
    });
    s += '<polyline fill="none" stroke="' + (o.color || 'var(--accent)') + '" stroke-width="1.6" points="' + pts.join(' ') + '"/></svg>';
    return s;
  }

  function ratioSeries(i) { return S.hist[i].map(function (p) { return p.ratio; }); }

  function renderBanner() {
    var d = S.n ? P.diagnose(S.rows) : { level: 'grey', title: 'Not connected',
      sub: 'Press Connect to pair with the controller, or Demo to try the app.' };
    var b = $('banner');
    b.className = 'banner ' + d.level;
    $('bannerTitle').textContent = d.title;
    $('bannerSub').textContent = d.sub + (S.pressureFault ? ' Pressure sensor fault: check its wiring.' : '');
  }

  function renderMap() {
    var n = S.n;
    if (!n) { $('map').innerHTML = '<p class="muted">Waiting for data…</p>'; return; }
    var W = 360, H = 62 + n * 60, x0 = 44, x1 = 336, i, s;
    s = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Field map">';
    s += '<rect x="4" y="6" width="84" height="22" rx="6" fill="var(--accent)"/>' +
         '<text x="46" y="21" text-anchor="middle" style="fill:#fff">' +
         (S.pressure == null ? '– bar' : S.pressure.toFixed(2) + ' bar') + '</text>';
    s += '<text x="94" y="21" class="muted">submain inlet</text>';
    s += '<line x1="' + x0 + '" y1="30" x2="' + x0 + '" y2="' + (H - 14) + '" stroke="var(--grey)" stroke-width="7" stroke-linecap="round"/>';
    for (i = 0; i < n; i++) {
      var y = 66 + i * 60, r = S.rows[i], col = COLORS[r.state], bad = r.state === 'YELLOW' || r.state === 'RED';
      if (bad) {
        s += '<rect class="pulse" x="' + (x0 + 56) + '" y="' + (y - 15) + '" width="' + (x1 - x0 - 52) +
             '" height="30" rx="8" fill="' + col + '" opacity=".3"/>';
      }
      if (i === S.selected) {
        s += '<rect x="' + (x0 + 8) + '" y="' + (y - 28) + '" width="' + (W - x0 - 10) + '" height="52" rx="10" fill="none" stroke="var(--fg)" stroke-dasharray="4 3" opacity=".5"/>';
      }
      s += '<g data-i="' + i + '" style="cursor:pointer">';
      s += '<rect x="' + x0 + '" y="' + (y - 28) + '" width="' + (W - x0) + '" height="52" fill="transparent"/>';
      s += '<line x1="' + x0 + '" y1="' + y + '" x2="' + x1 + '" y2="' + y + '" stroke="' + col + '" stroke-width="5" stroke-linecap="round"/>';
      for (var d = x0 + 84; d < x1 - 4; d += 28) {
        s += '<circle cx="' + d + '" cy="' + (y + 7) + '" r="2.6" fill="' + col + '"/>';
      }
      s += '<rect x="' + (x0 + 8) + '" y="' + (y - 10) + '" width="44" height="20" rx="5" fill="' + col + '"/>';
      s += '<text x="' + (x0 + 30) + '" y="' + (y + 4) + '" text-anchor="middle" style="fill:#fff;font-weight:700">L' + (i + 1) + '</text>';
      s += '<text x="' + (x0 + 58) + '" y="' + (y - 19) + '">' + fmtFlow(r.state === 'IDLE' || r.state === 'NOT_CALIBRATED' ? null : r.flow) +
           ' · ' + (r.state === 'CALIBRATING' ? 'learning ' + r.calPct + '%' : fmtPct(r.ratio) + ' of normal') + '</text>';
      s += '<rect x="' + x1 + '" y="' + (y - 5) + '" width="6" height="10" rx="2" fill="var(--grey)"/>';
      if (bad) {
        s += '<text x="' + x1 + '" y="' + (y + 28) + '" text-anchor="end" style="font-weight:700">' +
             (r.state === 'RED' ? 'Critical: clog or kink on this lateral' : 'Clogging on this lateral') + '</text>';
      }
      s += '</g>';
    }
    s += '</svg>';
    $('map').innerHTML = s;
  }

  function renderTiles() {
    var h = '';
    for (var i = 0; i < S.n; i++) {
      var r = S.rows[i];
      h += '<div class="tile' + (i === S.selected ? ' sel' : '') + '" data-i="' + i + '">' +
           '<div><span class="dot" style="background:' + COLORS[r.state] + '"></span><b>Lateral ' + (i + 1) + '</b></div>' +
           '<div class="big">' + (r.state === 'IDLE' || r.state === 'NOT_CALIBRATED' ? '–' : r.flow.toFixed(2)) + '<span class="muted" style="font-size:12px"> L/min</span></div>' +
           '<div class="muted">' + (r.state === 'CALIBRATING' ? 'Learning ' + r.calPct + '%' : fmtPct(r.ratio) + ' · ' + LABEL[r.state]) + '</div>' +
           spark(ratioSeries(i), { min: 0.5, max: 1.1, lines: [0.9, 0.8], color: COLORS[r.state] }) +
           '</div>';
    }
    $('tiles').innerHTML = h || '<p class="muted">No data yet.</p>';
  }

  var ADVICE = {
    GREEN: 'Normal. Nothing to do.',
    YELLOW: 'Early clogging. Flush this lateral at the next irrigation, then check that the reading recovers.',
    RED: 'Flow is well below normal. Check for a kinked pipe or a closed valve, flush the lateral end, then inspect the drippers.',
    CALIBRATING: 'Learning what normal looks like for this lateral. Keep the water steady and clean.',
    WARMING_UP: 'Collecting the first readings.',
    IDLE: 'Water is off, so there is no reading.',
    NOT_CALIBRATED: 'Run clean water through the lateral and press Calibrate.'
  };

  function renderDetail() {
    var el = $('detail');
    if (!S.n) { el.innerHTML = ''; return; }
    var i = S.selected, r = S.rows[i], lost = r.ratio == null ? '–' : Math.max(0, Math.round((1 - r.ratio) * 100)) + '%';
    el.innerHTML = '<h2>Lateral ' + (i + 1) + ' detail</h2>' +
      '<div><span class="dot" style="background:' + COLORS[r.state] + '"></span><b>' + LABEL[r.state] + '</b></div>' +
      '<div class="kv"><span>Flow now</span><span>' + (r.state === 'IDLE' ? '–' : fmtFlow(r.flow)) + '</span>' +
      '<span>Compared with normal</span><span>' + fmtPct(r.ratio) + '</span>' +
      '<span>Flow lost</span><span>' + lost + '</span>' +
      '<span>Where</span><span>Somewhere on this lateral (position along it needs end sensors)</span></div>' +
      spark(ratioSeries(i), { min: 0.5, max: 1.1, lines: [0.9, 0.8], color: COLORS[r.state], n: 600 }) +
      '<p class="hint">Last readings, pressure-corrected. Dashed lines: yellow at 90%, red at 80%.</p>' +
      '<p>' + ADVICE[r.state] + '</p>' +
      '<button id="btnCalOne">Recalibrate lateral ' + (i + 1) + '</button>';
    var b = $('btnCalOne');
    if (b) b.onclick = function () {
      if (confirm('Recalibrate lateral ' + (i + 1) + '? Only do this when it is clean and running normally.')) sendCalibrate(i);
    };
  }

  function renderPressure() {
    $('pVal').textContent = S.pressure == null ? '–' : S.pressure.toFixed(2) + ' bar';
    $('pSpark').innerHTML = spark(S.pHist, { n: 300 });
  }

  function renderLog() {
    $('log').innerHTML = S.log.length ? S.log.map(function (e) {
      return '<div><span class="muted">' + e.t + '</span> ' + e.text.replace(/</g, '&lt;') + '</div>';
    }).join('') : '<span class="muted">No events yet.</span>';
  }

  function updateButtons() {
    var c = $('btnConnect');
    c.textContent = S.mode === 'ble' ? 'Disconnect' : 'Connect';
    var d = $('btnDemo');
    d.textContent = S.mode === 'demo' ? 'Stop demo' : 'Demo';
  }

  function render() {
    renderBanner(); renderMap(); renderTiles(); renderDetail(); renderPressure(); renderLog();
  }

  // ---------------------------------------------------------------- CSV export + session log
  function logSession() {
    if (!S.n || S.mode === 'idle') return;
    var row = [new Date().toISOString(), S.pressure == null ? '' : S.pressure.toFixed(2)];
    for (var i = 0; i < S.n; i++) {
      var r = S.rows[i];
      row.push(r.flow.toFixed(2), r.ratio == null ? '' : r.ratio.toFixed(3), r.state);
    }
    S.session.push(row.join(','));
    if (S.session.length > MAX_SESSION) S.session.shift();
  }

  function exportCsv() {
    if (!S.session.length) { toast('No data recorded yet.'); return; }
    var head = ['time', 'pressure_bar'];
    for (var i = 1; i <= S.n; i++) head.push('flow' + i + '_lpm', 'ratio' + i, 'state' + i);
    var blob = new Blob([head.join(',') + '\n' + S.session.join('\n')], { type: 'text/csv' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'elytra-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }

  // ---------------------------------------------------------------- wiring
  function init() {
    loadLog();
    if (!('bluetooth' in navigator)) {
      var s = $('support');
      s.hidden = false;
      s.textContent = 'This browser cannot use Bluetooth. Use Chrome on Android or on a computer (iPhone Safari does not support it). Demo mode still works.';
    }
    $('btnConnect').onclick = function () {
      if (S.mode === 'ble') disconnectBle();
      else if (!('bluetooth' in navigator)) toast('Bluetooth is not available in this browser.');
      else connectBle();
    };
    $('btnDemo').onclick = function () { if (S.mode === 'demo') stopDemo(); else startDemo(); };
    $('btnCalAll').onclick = function () {
      if (confirm('Calibrate all laterals? Only do this with clean water running normally through every lateral.')) sendCalibrate(null);
    };
    $('btnCsv').onclick = exportCsv;
    $('btnClear').onclick = function () { S.log = []; try { localStorage.removeItem('elytra.log'); } catch (e) { /* ignore */ } renderLog(); };

    function pick(e) {
      var t = e.target.closest ? e.target.closest('[data-i]') : null;
      if (t) { S.selected = parseInt(t.getAttribute('data-i'), 10); render(); }
    }
    $('map').addEventListener('click', pick);
    $('tiles').addEventListener('click', pick);

    $('demoSliders').addEventListener('input', function (e) {
      var el = e.target, c = el.getAttribute('data-clog');
      if (c !== null) { demo.clog[+c] = el.value / 100; $('clogv' + c).textContent = el.value + '%'; }
      else if (el.id === 'pumpSlider') { demo.pump = el.value / 100; $('pumpv').textContent = el.value + '%'; }
    });

    setInterval(render, 500);
    setInterval(logSession, 1000);
    render(); updateButtons();
  }

  // hooks for automated tests
  window.ELYTRA = { S: S, demo: demo, handlePacket: handlePacket, demoTick: demoTick, startDemo: startDemo, render: render };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
