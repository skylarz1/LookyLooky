/**
 * Feature checks: multi-camera audio, zoom (wheel + pinch + reset), quality.
 *   node test/features.js https://localhost:8443 [http://localhost:8080]
 * Creates four test-pattern cameras with different tones (300/500/700/900 Hz)
 * and a 2x2 layout "feat" through the API, then drives Chromium.
 */
const { chromium } = require('playwright');
const BASE = process.argv[2] || 'https://localhost:8443';
const API = process.argv[3] || BASE.replace('https:', 'http:').replace(/:\d+$/, ':8080');
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const TONES = [300, 500, 700, 900];

/** Wait (up to `ms`) until no H.264 copy runs any more: the idle stop after its last viewer left. */
async function p0Wait(apiFn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const rows = ((await apiFn('GET', '/api/stats')).sessions || []).filter((x) => x.compat && x.state !== 'idle');
    if (!rows.length) return true;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

async function api(method, path, body) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return r.json().catch(() => ({}));
}

/** In the page: route every pane's audio also into one analyser and report which tones are present. */
async function measureTones(p) {
  return p.evaluate(async (tones) => {
    const panes = [...window.__claudiferGrid._panes.values()];
    for (const pane of panes) pane._client.setMuted(false);           // everyone audible at once
    await new Promise((r) => setTimeout(r, 2500));
    const clients = panes.map((x) => x._client);
    const ctx = clients.find((c) => c._audioCtx)?._audioCtx;
    if (!ctx) return { error: 'no audio context' };
    const an = ctx.createAnalyser(); an.fftSize = 16384; an.smoothingTimeConstant = 0.6;
    for (const c of clients) c._audioGain?.connect(an);
    await new Promise((r) => setTimeout(r, 1500));
    const bins = new Float32Array(an.frequencyBinCount); an.getFloatFrequencyData(bins);
    const hz = ctx.sampleRate / an.fftSize;
    const at = (f) => Math.max(...[-2, -1, 0, 1, 2].map((d) => bins[Math.round(f / hz) + d]));
    const noise = [1100, 1300, 1700, 2300].map(at).reduce((a, b) => a + b, 0) / 4;
    return {
      ctx: ctx.state, rate: ctx.sampleRate, mode: clients[0]._audioMode,
      levels: Object.fromEntries(tones.map((t) => [t, Math.round(at(t))])), noise: Math.round(noise),
      scheduled: clients.map((c) => c.getStats().audioScheduled),
    };
  }, TONES);
}

(async () => {
  for (let i = 0; i < 4; i++) {
    await api('POST', '/api/cameras', { id: `tone${i}`, name: `Tone ${TONES[i]}`, group: 'Feature test', force: true,
      sources: [{ label: 'main', url: `test:960x540@25?tone=${TONES[i]}` }, { label: 'sub', url: `test:480x270@25?tone=${TONES[i]}` }] });
  }
  await api('POST', '/api/layouts', { id: 'feat', name: 'feat', gridType: '2x2',
    slots: { 0: { cameraId: 'tone0' }, 1: { cameraId: 'tone1' }, 2: { cameraId: 'tone2' }, 3: { cameraId: 'tone3' } } });

  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const open = async (url, { init, viewport = { width: 1280, height: 800 }, touch = false } = {}) => {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport, hasTouch: touch });
    if (init) await ctx.addInitScript(init);
    const p = await ctx.newPage();
    const errors = []; p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(BASE + url); await p.waitForTimeout(5000);
    return { p, ctx, errors };
  };

  // ── 1. Multi-camera audio, Opus (Chrome / Safari 26+) ──
  {
    const { p, ctx } = await open('/camera-view.html?layout=feat');
    await p.mouse.click(5, 5);
    const r = await measureTones(p);
    const heard = TONES.filter((t) => r.levels?.[t] > r.noise + 20);
    check('audio (Opus): all four cameras audible at once', heard.length === 4, JSON.stringify(r));
    await ctx.close();
  }
  // ── 2. Multi-camera audio, PCM fallback (iPad 6th gen / Safari < 26) ──
  {
    const { p, ctx } = await open('/camera-view.html?layout=feat', { init: () => { delete window.AudioDecoder; delete window.EncodedAudioChunk; delete window.AudioData; } });
    await p.mouse.click(5, 5);
    const r = await measureTones(p);
    const heard = TONES.filter((t) => r.levels?.[t] > r.noise + 20);
    check('audio (PCM, iPad path): all four cameras audible at once', r.mode === 'pcm' && heard.length === 4, JSON.stringify(r));
    await ctx.close();
  }
  // ── 3. Zoom: wheel toward the cursor ──
  {
    const { p, ctx, errors } = await open('/camera-view.html?layout=feat');
    const box = await p.locator('#card-tone0 .video-wrap').boundingBox();
    const px = box.x + box.width * 0.75, py = box.y + box.height * 0.25;
    await p.mouse.move(px, py);
    for (let i = 0; i < 5; i++) await p.mouse.wheel(0, -120);
    await p.waitForTimeout(300);
    const z = await p.evaluate(() => { const pane = window.__claudiferGrid.getPane('tone0'); return { ...pane._zoom, t: document.getElementById(pane.canvasId).style.transform, badge: document.getElementById(pane.zoomBadgeId).textContent }; });
    // The content point under the cursor before zooming (0.75, 0.25) must still be under it: fx = x + 0.75*s
    const fx = z.x + 0.75 * z.s, fy = z.y + 0.25 * z.s;
    check('zoom: wheel zooms in toward the cursor', z.s > 2 && Math.abs(fx - 0.75) < 0.01 && Math.abs(fy - 0.25) < 0.01, JSON.stringify(z));
    for (let i = 0; i < 20; i++) await p.mouse.wheel(0, 200);
    const back = await p.evaluate(() => window.__claudiferGrid.getPane('tone0')._zoom.s);
    check('zoom: wheel back out stops at 1×', back === 1, `scale ${back}`);
    check('zoom: no page errors', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  // ── 4. Zoom: two-finger pinch (iPad) ──
  {
    const { p, ctx } = await open('/camera-view.html?layout=feat', { touch: true, viewport: { width: 1024, height: 768 } });
    const box = await p.locator('#card-tone1 .video-wrap').boundingBox();
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
    const cdp = await ctx.newCDPSession(p);
    const pts = (d) => [{ x: cx - d, y: cy, id: 1 }, { x: cx + d, y: cy, id: 2 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts(20) });
    for (let d = 25; d <= 100; d += 5) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts(d) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const z = await p.evaluate(() => window.__claudiferGrid.getPane('tone1')._zoom);
    check('zoom: pinch out zooms the pane', z.s > 3, JSON.stringify(z));
    await ctx.close();
  }
  // ── 5. Zoom resets when the wall's main pane changes ──
  {
    const { p, ctx } = await open('/wall.html?layout=feat', { viewport: { width: 1024, height: 768 } });
    const main = await p.evaluate(() => window.__claudiferWall.selectedID);
    const box = await p.locator(`#card-${main} .video-wrap`).boundingBox();
    await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 4; i++) await p.mouse.wheel(0, -120);
    const before = await p.evaluate((id) => window.__claudiferGrid?.getPane?.(id)?._zoom.s ?? window.__claudiferWall.grid.getPane(id)._zoom.s, main);
    await p.click('#card-tone2');
    await p.waitForTimeout(500);
    const after = await p.evaluate((id) => window.__claudiferWall.grid.getPane(id)._zoom.s, main);
    const sel = await p.evaluate(() => window.__claudiferWall.selectedID);
    check('zoom: resets when another camera becomes main', before > 1 && after === 1 && sel === 'tone2', `main ${main} zoom ${before.toFixed(2)} → ${after}, now main: ${sel}`);
    await ctx.close();
  }
  // ── 6. Quality: policy, pane button, view override ──
  {
    const { p, ctx, errors } = await open('/cameras.html');
    await p.selectOption('#layoutSelect', 'feat'); await p.waitForTimeout(5000);
    const q = () => p.evaluate(() => [...window.__claudiferGrid._panes.values()].map((x) => `${x.cameraId}:${x.effectiveQuality}`).join(' '));
    const policy = await q();
    check('quality: server policy default is substreams only', !/main/.test(policy), policy);
    // Hover shows the HQ/LQ control; click it.
    await p.hover('#card-tone0 .video-wrap'); await p.waitForTimeout(400);   // let the fade-in finish
    const vis = await p.evaluate(() => getComputedStyle(document.querySelector('#card-tone0 .quality-ctl')).opacity);
    await p.click('#card-tone0 .quality-btn'); await p.waitForTimeout(3500);
    const pane = await p.evaluate(() => { const x = window.__claudiferGrid.getPane('tone0'); return { q: x._currentQuality, label: document.querySelector('#card-tone0 .quality-btn').textContent, manual: document.querySelector('#card-tone0 .quality-ctl').classList.contains('manual'), frames: x._client.getStats().framesRendered }; });
    check('quality: hover shows HQ/LQ, click switches that pane to High', vis === '1' && pane.q === 'main' && pane.label === 'HQ' && pane.manual && pane.frames > 0, JSON.stringify({ vis, ...pane }));
    const others = await q();
    check('quality: other panes stay Low', /tone1:sub/.test(others) && /tone3:sub/.test(others), others);
    // View-wide High
    await p.selectOption('#qualitySelect', 'main'); await p.waitForTimeout(3500);
    const all = await q();
    check('quality: view override High switches every pane', !/:sub/.test(all), all);
    // Pane "A" returns tone0 to automatic; view back to Auto → all Low
    await p.hover('#card-tone0 .video-wrap'); await p.click('#card-tone0 .quality-auto');
    await p.selectOption('#qualitySelect', ''); await p.waitForTimeout(3500);
    const auto = await q();
    check('quality: back to Auto returns everything to the policy', !/:main/.test(auto), auto);
    // Policy 'large': at 1280x800 a 2x2 pane is ~620 px wide < 1280 → Low; threshold 500 → High
    await p.evaluate(() => window.__claudiferGrid.setQualityPolicy('large', 500)); await p.waitForTimeout(3500);
    const large = await q();
    check('quality: "large" policy gives big panes High', !/:sub/.test(large), large);
    check('quality: no page errors', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  // ── 7. Per-pane speakers ──
  {
    const heard = (p) => p.evaluate(async (tones) => {
      const panes = [...window.__claudiferGrid._panes.values()];
      await new Promise((r) => setTimeout(r, 2500));
      const clients = panes.map((x) => x._client).filter(Boolean);
      const ctx = clients.find((c) => c._audioCtx)?._audioCtx;
      if (!ctx) return [];
      const an = ctx.createAnalyser(); an.fftSize = 16384; an.smoothingTimeConstant = 0.5;
      for (const c of clients) c._audioGain?.connect(an);
      await new Promise((r) => setTimeout(r, 1200));
      const bins = new Float32Array(an.frequencyBinCount); an.getFloatFrequencyData(bins);
      const hz = ctx.sampleRate / an.fftSize;
      const at = (f) => Math.max(...[-2, -1, 0, 1, 2].map((d) => bins[Math.round(f / hz) + d]));
      for (const c of clients) { try { c._audioGain?.disconnect(an); } catch {} }
      return tones.filter((t) => at(t) > -70);
    }, TONES);
    const { p, ctx, errors } = await open('/cameras.html');
    await p.selectOption('#layoutSelect', 'feat'); await p.waitForTimeout(5000);
    // A clean slate: nothing focused, master muted.
    await p.evaluate(() => { window.__claudiferGrid.setFocusedCamera(null, 1, true); });
    const none = await heard(p);
    check('speakers: nothing pressed → silent', none.length === 0, `heard ${JSON.stringify(none)}`);
    for (const id of ['tone1', 'tone3']) { await p.hover(`#card-${id} .video-wrap`); await p.waitForTimeout(300); await p.click(`#card-${id} .speaker-btn`); }
    const two = await heard(p);
    const btn = await p.evaluate(() => ['tone0', 'tone1', 'tone2', 'tone3'].map((id) => document.querySelector(`#card-${id} .speaker-btn`).className).join(' | '));
    check('speakers: two pane speakers → exactly those two cameras heard', JSON.stringify(two) === JSON.stringify([500, 900]), `heard ${JSON.stringify(two)}; buttons: ${btn}`);
    // Master: unmute (focus none) then mute again → clears the pane speakers.
    await p.click('#globalMuteBtn'); await p.click('#globalMuteBtn');
    const cleared = await heard(p);
    check('speakers: top mute button silences pane speakers too', cleared.length === 0, `heard ${JSON.stringify(cleared)}`);
    // Normal single-focus behaviour still intact: focus tone2 + unmute master → only tone2.
    await p.evaluate(() => { window.__claudiferGrid.setFocusedCamera('tone2', 1, false); });
    const focus = await heard(p);
    check('speakers: default single focused audio unchanged', JSON.stringify(focus) === JSON.stringify([700]), `heard ${JSON.stringify(focus)}`);
    // Focus + one extra.
    await p.hover('#card-tone0 .video-wrap'); await p.waitForTimeout(300); await p.click('#card-tone0 .speaker-btn');
    const plus = await heard(p);
    check('speakers: focused camera plus a pane speaker', JSON.stringify(plus) === JSON.stringify([300, 700]), `heard ${JSON.stringify(plus)}`);
    check('speakers: no page errors', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  // ── 8. Wall: a preview's speaker promotes it to full motion and plays it with the main pane ──
  {
    const { p, ctx, errors } = await open('/wall.html?layout=feat', { viewport: { width: 1024, height: 768 } });
    const main = await p.evaluate(() => window.__claudiferWall.selectedID);
    const prev = ['tone1', 'tone2', 'tone3'].find((id) => id !== main);
    const modeBefore = await p.evaluate((id) => window.__claudiferWall.grid.getPane(id).effectiveMode, prev);
    await p.hover(`#card-${prev} .video-wrap`); await p.waitForTimeout(300);
    await p.click(`#card-${prev} .speaker-btn`); await p.waitForTimeout(4000);
    const st = await p.evaluate((id) => { const g = window.__claudiferWall.grid; const x = g.getPane(id); return { mode: x.effectiveMode, audible: g.isPaneAudible(id), muted: x._client?._muted }; }, prev);
    check('wall: preview speaker → full motion and audible', modeBefore === 'thumbnail' && st.mode === 'webcodecs' && st.audible && st.muted === false, JSON.stringify({ modeBefore, ...st }));
    check('wall: no page errors', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  // ── 9. Network errors: a pane with no picture says why instead of looking stalled ──
  // 192.0.2.1 is TEST-NET (never answers); 127.0.0.1:1 is a live host with nothing on the port.
  await api('POST', '/api/cameras', { id: 'lost', name: 'Lost', group: 'Feature test', force: true, sources: [{ label: 'main', url: 'rtsp://192.0.2.1:554/stream' }] });
  await api('POST', '/api/cameras', { id: 'shut', name: 'Shut', group: 'Feature test', force: true, sources: [{ label: 'main', url: 'rtsp://127.0.0.1:1/stream' }] });
  await api('POST', '/api/layouts', { id: 'neterr', name: 'neterr', gridType: '2x2',
    slots: { 0: { cameraId: 'tone0' }, 1: { cameraId: 'lost' }, 2: { cameraId: 'shut' } } });
  const cover = (p, id) => p.evaluate((cid) => {
    const el = document.querySelector(`#card-${cid} .stream-problem`);
    return el && !el.hidden ? el.innerText.replace(/\s+/g, ' ').trim() : '';
  }, id);
  const SINCE = /No video since \d{1,2}:\d{2}\s?[AP]M/;
  {
    const { p, ctx, errors } = await open('/camera-view.html?layout=neterr');
    await p.waitForTimeout(10000);
    const lost = await cover(p, 'lost'), shut = await cover(p, 'shut'), tone = await cover(p, 'tone0');
    check('network: unreachable camera → "Network error / can’t be reached / since h:mm AM"',
      /^Network error/.test(lost) && /can.t be reached/.test(lost) && SINCE.test(lost), lost || 'no cover');
    check('network: closed port → "Camera error" with the reason', /^Camera error/.test(shut) && /refused/.test(shut), shut || 'no cover');
    check('network: a live pane has no cover', tone === '', tone);
    const cams = (await api('GET', '/api/cameras')).cameras || [];
    const kind = (id) => cams.find((c) => c.id === id)?.problem?.kind;
    check('network: /api/cameras reports the problem kind', kind('lost') === 'network' && kind('shut') === 'camera' && !kind('tone0'),
      JSON.stringify(cams.filter((c) => ['lost', 'shut'].includes(c.id)).map((c) => c.problem)));
    // Kinds the dev instance can't produce for real: the whole camera network
    // down (other cameras play here), and this device losing the server.
    const down = await p.evaluate(() => {
      const pane = window.__claudiferGrid.getPane('tone0');
      pane._onStatus('problem', { kind: 'network-down', since: Date.now() - 3 * 3600e3, text: '' });
      const t = document.querySelector('#card-tone0 .stream-problem').innerText;
      pane._onStatus('streaming');
      return { t, hidden: document.querySelector('#card-tone0 .stream-problem').hidden };
    });
    check('network: "camera network down" cover, cleared by the next picture',
      /No camera can be reached/.test(down.t) && /No video since /.test(down.t) && down.hidden, JSON.stringify(down));
    await p.evaluate(() => window.__claudiferGrid.getPane('tone0')._onStatus('reconnecting'));
    await p.waitForTimeout(10500);
    const lostServer = await cover(p, 'tone0');
    await p.evaluate(() => window.__claudiferGrid.getPane('tone0')._onStatus('subscribed'));
    check('network: socket to the server down 10 s → "Lost the connection", gone on reconnect',
      /Lost the connection to LookyLooky/.test(lostServer) && (await cover(p, 'tone0')) === '', lostServer);
    check('network: no page errors', errors.length === 0, errors.join(' | '));

    // The dashboard header, while the view above still watches the cameras.
    const d = await open('/cameras.html');
    await d.p.waitForTimeout(5000);
    const alert = await d.p.evaluate(() => { const el = document.getElementById('networkAlert'); return el && !el.hidden ? el.textContent : ''; });
    check('network: dashboard header says how many cameras can’t be reached', /^Network error: 1 camera can.t be reached \(since \d{1,2}:\d{2}\s?[AP]M\)$/.test(alert), alert || 'hidden');
    await d.ctx.close();
    await ctx.close();
  }
  // ── 10. The same on the wall, where the previews are JPEG thumbnails ──
  {
    const { p, ctx, errors } = await open('/wall.html?layout=neterr', { viewport: { width: 1024, height: 768 } });
    await p.waitForTimeout(8000);
    const st = await p.evaluate(() => {
      const w = window.__claudiferWall;
      return { main: w.selectedID, lostMode: w.grid.getPane('lost')?.effectiveMode };
    });
    const lost = await cover(p, 'lost');
    check('network: wall thumbnail of an unreachable camera says so', st.lostMode === 'thumbnail' && /^Network error/.test(lost) && SINCE.test(lost),
      `${JSON.stringify(st)} ${lost || 'no cover'}`);
    check('network (wall): no page errors', errors.length === 0, errors.join(' | '));
    await ctx.close();
  }
  await api('DELETE', '/api/layouts/neterr');
  for (const id of ['lost', 'shut']) await api('DELETE', `/api/cameras/${id}`);

  // ── 11. Low-delay (desynchronized) canvas: a server setting, with ?desync=1 / ?desync=0 per page ──
  // What is checked is the mode each pane ASKS the browser for.  Whether the
  // screen then tears can only be judged by eye on a real display, and a
  // browser may ignore the request (headless Chromium usually does): the
  // "browser granted" value is printed, not asserted.
  try {
    // What every canvas on the page asked for and got: [{ asked, granted }]
    const modes = (p) => p.evaluate(() => {
      const grid = window.__claudiferGrid || window.__claudiferWall?.grid;
      return [...grid._panes.values()].map((x) => {
        const c = x._client; if (!c) return { asked: null };
        const r = c._renderer || c;                       // full motion: its renderer; thumbnail: the client itself
        return { asked: r.lowDelay, granted: r._ctx?.getContextAttributes?.().desynchronized };
      });
    });
    const all = (m, want) => m.length > 0 && m.every((x) => x.asked === want);
    const lowDelay = async () => (await api('GET', '/api/info')).webcodecs?.lowDelayCanvas;

    await api('PUT', '/api/settings', { webcodecs: { lowDelayCanvas: false } });
    check('low delay: off by default in /api/info', (await lowDelay()) === false);

    // Dashboard with the setting off, then switch it on in the Settings dialog.
    const d = await open('/cameras.html');
    d.p.on('dialog', (dlg) => dlg.accept());                 // "Settings saved" alert
    await d.p.selectOption('#layoutSelect', 'feat'); await d.p.waitForTimeout(4000);
    const off = await modes(d.p);
    check('low delay: setting off → panes draw in normal canvas mode', all(off, false), JSON.stringify(off));
    await d.p.click('button[title="Settings"]'); await d.p.waitForTimeout(800);
    await d.p.click('.stab[data-tab="streaming"]');
    const help = (await d.p.textContent('#setWcLowDelayCanvasHelp')).replace(/\s+/g, ' ');
    const box = await d.p.isChecked('#setWcLowDelayCanvas');
    check('low delay: Settings shows the checkbox, unchecked, with its explanation',
      box === false && /one screen frame less video delay/.test(help) && /may tear/.test(help) && /No effect on sound/.test(help) && /reloaded/.test(help) && /\?desync=1/.test(help) && /\?desync=0/.test(help), help);
    await d.p.check('#setWcLowDelayCanvas');
    await d.p.click('#settingsModal button:has-text("Save")'); await d.p.waitForTimeout(1500);
    const saved = (await api('GET', '/api/settings')).webcodecs?.lowDelayCanvas;
    check('low delay: Save stores it and /api/info reports it', saved === true && (await lowDelay()) === true, `settings ${saved}`);
    check('low delay (dashboard): no page errors', d.errors.length === 0, d.errors.join(' | '));
    await d.ctx.close();

    // Pages loaded from now on use it: dashboard (dialog shows it checked), view page, wall.
    const d2 = await open('/cameras.html');
    await d2.p.selectOption('#layoutSelect', 'feat'); await d2.p.waitForTimeout(4000);
    const on = await modes(d2.p);
    await d2.p.click('button[title="Settings"]'); await d2.p.waitForTimeout(800);
    const boxOn = await d2.p.isChecked('#setWcLowDelayCanvas');
    check('low delay: setting on → after a reload the dashboard asks for the low-delay canvas', all(on, true) && boxOn === true, `${JSON.stringify(on)} checkbox ${boxOn}`);
    console.log(`      (browser granted desynchronized: ${JSON.stringify(on.map((x) => x.granted))})`);
    await d2.ctx.close();

    const v = await open('/camera-view.html?layout=feat');
    const view = await modes(v.p);
    check('low delay: setting on → the view page asks for it too', all(view, true), JSON.stringify(view));
    check('low delay (view): pictures still play, no page errors',
      (await v.p.evaluate(() => [...window.__claudiferGrid._panes.values()].every((x) => x._client.getStats().framesRendered > 0))) && v.errors.length === 0, v.errors.join(' | '));
    await v.ctx.close();

    const w = await open('/wall.html?layout=feat', { viewport: { width: 1024, height: 768 } });
    const wall = await modes(w.p);
    check('low delay: setting on → the wall asks for it (main pane and thumbnails)', all(wall, true), JSON.stringify(wall));
    await w.ctx.close();

    // Per-page overrides, both ways.
    const v0 = await open('/camera-view.html?layout=feat&desync=0');
    const forcedOff = await modes(v0.p);
    check('low delay: ?desync=0 turns it off for that page while the setting is on', all(forcedOff, false), JSON.stringify(forcedOff));
    await v0.ctx.close();

    await api('PUT', '/api/settings', { webcodecs: { lowDelayCanvas: false } });
    const v1 = await open('/camera-view.html?layout=feat&desync=1');
    const forcedOn = await modes(v1.p);
    check('low delay: ?desync=1 turns it on for that page while the setting is off', all(forcedOn, true), JSON.stringify(forcedOn));
    await v1.ctx.close();
  } catch (err) {
    check('low delay: test ran to the end', false, err.message);
  } finally {
    await api('PUT', '/api/settings', { webcodecs: { lowDelayCanvas: false } });   // leave the instance as found
  }

  // ── 12. The H.264 copy, for a browser that can't decode H.265 (server/compat-copy.js) ──
  // Needs an H.265 file inside the instance, e.g. made there with
  //   ffmpeg -f lavfi -i testsrc2=size=704x480:rate=15 -f lavfi -i sine -t 20 -c:v libx265 -tag:v hvc1 -c:a aac /data/hevc.mp4
  // and LOOKY_HEVC_FILE=/data/hevc.mp4.  The "broken" browser is the Windows 10 Chrome of issue 29:
  // WebCodecs says it supports H.265, then every decode fails; <video> says no to H.265.
  const HEVC = process.env.LOOKY_HEVC_FILE;
  if (!HEVC) console.log('SKIP  H.264 copy checks: set LOOKY_HEVC_FILE to an H.265 file inside the instance');
  else {
    await api('POST', '/api/cameras', { id: 'hevc', name: 'HEVC', group: 'Feature test', force: true, sources: [{ label: 'main', url: HEVC }] });
    await api('POST', '/api/layouts', { id: 'compat', name: 'compat', gridType: '2x2', slots: { 0: { cameraId: 'hevc' }, 1: { cameraId: 'tone0' } } });
    const broken = () => {
      const Real = window.VideoDecoder;
      const h265 = (c) => /^(hvc1|hev1)/.test(c || '');
      class Broken extends Real {
        constructor(init) { super(init); this._onErr = init.error; }
        configure(c) { this._fake = h265(c.codec); if (!this._fake) super.configure(c); }
        get state() { return this._fake ? (this._dead ? 'closed' : 'configured') : super.state; }
        get decodeQueueSize() { return this._fake ? 0 : super.decodeQueueSize; }
        decode(chunk) {
          if (!this._fake) { super.decode(chunk); return; }
          if (this._dead) return;
          this._dead = true;
          setTimeout(() => this._onErr(new DOMException('Decoding error.', 'EncodingError')), 5);
        }
        close() { this._dead = true; try { super.close(); } catch { /* never configured */ } }
      }
      Broken.isConfigSupported = (c) => (h265(c.codec) ? Promise.resolve({ supported: true, config: c }) : Real.isConfigSupported(c));
      window.VideoDecoder = Broken;
      const t = MediaSource.isTypeSupported.bind(MediaSource);
      MediaSource.isTypeSupported = (x) => (/hvc1|hev1/.test(x) ? false : t(x));
    };
    const paneState = (p, id) => p.evaluate((cid) => {
      const c = window.__claudiferGrid.getPane(cid)?._client;
      return c && { compat: c._compat, onCopy: c._onCopy, fourCC: c._videoFourCC, frames: c._stats.framesRendered, mse: !!c._mse, error: c._lastDecoderError,
        memory: localStorage.getItem('looky.h264Copy') };
    }, id);
    const copies = async () => ((await api('GET', '/api/stats')).sessions || []).filter((x) => x.compat && x.state !== 'idle');
    {
      const { p, ctx, errors } = await open('/camera-view.html?layout=compat', { init: broken });
      await p.waitForTimeout(6000);
      const st = await paneState(p, 'hevc'), tone = await paneState(p, 'tone0');
      check('H.264 copy: H.265 fails on WebCodecs and <video> → the pane plays the copy', st.onCopy && st.fourCC === 'avc1' && st.frames > 20 && /hvc1/.test(st.memory || ''), JSON.stringify(st));
      check('H.264 copy: the H.264 pane on the same page stays on its own stream', !tone.compat && !tone.onCopy && tone.frames > 20, JSON.stringify(tone));
      const rows = await copies();
      check('H.264 copy: /api/stats shows one copy row for the camera', rows.length === 1 && rows[0].cameraId === 'hevc' && rows[0].videoCodec === 'h264', JSON.stringify(rows.map((r) => [r.cameraId, r.state, r.videoCodec, r.addedDelayMs, r.cpuPct])));
      // Reload: remembered for a day, so the copy is asked for at once.
      const t0 = Date.now();
      await p.reload();
      let again = null;
      for (let i = 0; i < 40; i++) { await p.waitForTimeout(250); again = await paneState(p, 'hevc'); if (again?.frames > 0) break; }
      check('H.264 copy: remembered: after a reload the copy plays without a failed decode first', again.onCopy && again.frames > 0 && !again.error, `${Date.now() - t0} ms; ${JSON.stringify(again)}`);
      check('H.264 copy: no page errors', errors.length === 0, errors.join(' | '));
      await ctx.close();
    }
    {
      const { p, ctx, errors } = await open('/camera-view.html?layout=compat&decoder=webcodecs', { init: broken });
      await p.waitForTimeout(4000);
      const st = await paneState(p, 'hevc');
      check('H.264 copy: ?decoder=webcodecs never asks for it', !st.compat && !st.onCopy && st.frames === 0, JSON.stringify(st));
      // Issue 22: nothing left to try → not a black pane, but "can't play" in plain words (after 10 s, not before).
      const early = await cover(p, 'hevc');
      await p.waitForTimeout(9000);
      const text = await cover(p, 'hevc'), tone = await cover(p, 'tone0');
      check('can’t decode: no cover during the first seconds', early === '', early);
      check('can’t decode: the pane says "Can’t play … H.265 video on this PC" with the hint and since when',
        /^Can.t play this camera here This browser can.t play H\.265 video on this PC\. Try Chrome with graphics acceleration turned on, or update the graphics driver\./.test(text) && SINCE.test(text), text || 'no cover');
      check('can’t decode: the H.264 pane on the same page plays, no cover', tone === '' && (await paneState(p, 'tone0')).frames > 20, tone);
      await p.waitForTimeout(5500);   // the next report
      const me = ((await api('GET', '/api/stats?viewers=1')).viewers || []).filter((v) => v.cameraId === 'hevc' && v.report);
      const r = me.length === 1 ? me[0].report : null;
      check('can’t decode: the viewer report carries cantDecode, the path and the decoder’s last error',
        r && r.cantDecode === true && r.path === 'webcodecs' && /EncodingError: Decoding error/.test(r.decoderError || '') && r.decoderOutputs === 0,
        JSON.stringify(me.map((v) => v.report && { cantDecode: v.report.cantDecode, path: v.report.path, decoderError: v.report.decoderError, decoderOutputs: v.report.decoderOutputs })));
      const tr = ((await api('GET', '/api/stats?viewers=1')).viewers || []).find((v) => v.cameraId === 'tone0' && v.report);
      check('can’t decode: a playing pane reports cantDecode false', tr && tr.report.cantDecode === false && tr.report.fps > 0, JSON.stringify(tr?.report && { cantDecode: tr.report.cantDecode, fps: tr.report.fps }));
      const s = await open('/stats.html');
      await s.p.waitForTimeout(3000);
      const notes = await s.p.evaluate(() => [...document.querySelectorAll('#viewers tr')].filter((row) => row.cells.length > 4 && /HEVC/.test(row.cells[2].textContent)).map((row) => row.cells[row.cells.length - 1].textContent));
      check('can’t decode: /stats shows it and the decoder error in the viewer’s notes',
        notes.length === 1 && /can.t decode/.test(notes[0]) && /EncodingError: Decoding error/.test(notes[0]), JSON.stringify(notes));
      check('can’t decode: no page errors', errors.length === 0 && s.errors.length === 0, [...errors, ...s.errors].join(' | '));
      await s.ctx.close();
      await ctx.close();
    }
    {
      const { p, ctx } = await open('/camera-view.html?layout=compat&decoder=h264');
      const st = await paneState(p, 'hevc'), tone = await paneState(p, 'tone0');
      check('H.264 copy: ?decoder=h264 forces it (H.265 camera on the copy, H.264 camera as it is)', st.onCopy && st.fourCC === 'avc1' && st.frames > 0 && tone.compat && !tone.onCopy && tone.frames > 0, JSON.stringify({ st, tone }));
      await ctx.close();
    }
    {
      // A capable browser (this Chromium, if it decodes H.265 at all) never asks; nothing to check if it can't.
      const { p, ctx } = await open('/camera-view.html?layout=compat');
      await p.waitForTimeout(2000);
      const st = await paneState(p, 'hevc');
      if (st.fourCC === 'hvc1' && st.frames > 0) check('H.264 copy: a browser that decodes H.265 never asks for the copy', !st.compat && !st.onCopy, JSON.stringify(st));
      else console.log(`INFO  this Chromium does not decode H.265 itself (${JSON.stringify(st)}); the capable-browser check ran on the H.264 pane above`);
      await ctx.close();
    }
    {
      // The cap: no copy may run.  The pane says so in plain words instead of staying black.
      const t0 = Date.now();
      check('H.264 copy: idle stop: the copy stops once nobody watches it (idleTimeoutMs, 30 s by default)', await p0Wait(api, 40000), `${Math.round((Date.now() - t0) / 1000)} s after the last page closed`);
      await api('PUT', '/api/settings', { compat: { maxCopies: 0 } });
      const { p, ctx } = await open('/camera-view.html?layout=compat&decoder=h264');
      const text = await cover(p, 'hevc');
      check('H.264 copy: at the cap the pane says why (no black pane)', /can.t play H\.265 video, and the server is already converting as many cameras as it can/.test(text), text || 'no cover');
      // Room again: the pane's next ask (every 20 s) gets the copy, and the cover goes with the first picture.
      await api('PUT', '/api/settings', { compat: { maxCopies: 8 } });
      await p.waitForTimeout(23000);
      const after = await cover(p, 'hevc'), st = await paneState(p, 'hevc');
      const retry = await p.evaluate(() => !!window.__claudiferGrid.getPane('hevc')._client._compatRetryTimer);
      check('H.264 copy: once there is room the copy plays, the cover goes and the asking stops', after === '' && st.onCopy && st.frames > 0 && !retry, JSON.stringify({ after, st, retry }));
      await ctx.close();
    }
    await api('DELETE', '/api/layouts/compat');
    await api('DELETE', '/api/cameras/hevc');
  }
  // ── 12. Relay first: each stream's addresses in order in the camera dialog, and where it plays from ──
  // The relay address is a closed port inside the instance: the relay fails,
  // gets its one quick retry, and the stream plays from the camera.  (A relay
  // that comes back is covered by test/network.js and the run on the test host.)
  try {
    await api('POST', '/api/cameras', { id: 'relayc', name: 'Relay test', group: 'Feature test', force: true,
      sources: [{ label: 'main', url: 'test:640x360@25?tone=400', relayUrl: 'rtsp://127.0.0.1:1/relayc' },
        { label: 'sub', url: 'test:320x180@25?tone=400', relayUrl: 'rtsp://127.0.0.1:1/relayc_sub' }] });
    await api('POST', '/api/layouts', { id: 'relayl', name: 'relayl', gridType: '2x2', slots: { 0: { cameraId: 'relayc' } } });
    // A viewer of the substream (a small pane): relay refused, 2 s, refused again, then the camera plays.
    const v = await open('/camera-view.html?layout=relayl');
    await v.p.waitForTimeout(4000);
    const d = await open('/cameras.html');
    const dialogs = []; d.p.on('dialog', (dlg) => { dialogs.push(dlg.message()); dlg.accept(); });
    await d.p.evaluate(() => showAddModal('relayc')); await d.p.waitForTimeout(1500);
    const form = await d.p.evaluate(() => ({
      order: [...document.querySelectorAll('#camSourceOrder fieldset')].map((f) => [f.dataset.variant, ...[...f.querySelectorAll('input')].map((i) => i.id)]),
      steps: [...document.querySelectorAll('#camSourceOrder fieldset[data-variant="main"] .src-step-name')].map((x) => x.textContent),
      hint: document.getElementById('camSourceOrderHint').textContent,
      relay: document.getElementById('camSubRelayUrl').value, cam: document.getElementById('camSubUrl').value,
      nowSub: document.getElementById('camNowSub').textContent, nowSubWarn: document.getElementById('camNowSub').classList.contains('warn'),
    }));
    check('relay: the camera dialog lists each stream\'s addresses in the order tried (relay, recorder, camera)',
      JSON.stringify(form.order) === JSON.stringify([['main', 'camRelayUrl', 'camDvrUrl', 'camUrl'], ['sub', 'camSubRelayUrl', 'camSubDvrUrl', 'camSubUrl']])
      && /Relay/.test(form.steps[0]) && /Recorder/.test(form.steps[1]) && /Camera/.test(form.steps[2])
      && /first address below that works: the relay, then the recorder \(DVR\), then the camera itself/.test(form.hint), JSON.stringify(form));
    check('relay: the dialog shows the saved addresses and that the substream plays from the camera, not the relay',
      form.relay === 'rtsp://127.0.0.1:1/relayc_sub' && form.cam === 'test:320x180@25?tone=400' && /playing from the camera now/.test(form.nowSub) && form.nowSubWarn, JSON.stringify(form));
    // Change the main stream's relay address in the dialog and save: the stream test fails on it, "Save anyway" keeps it.
    await d.p.fill('#camRelayUrl', 'rtsp://127.0.0.1:1/relayc_new');
    await d.p.click('#saveBtn'); await d.p.waitForTimeout(15000);
    const saved = (await api('GET', '/api/cameras/relayc')).sources || [];
    check('relay: a relay address typed in the dialog is tested first and saved after "Save anyway"',
      dialogs.some((m) => /Main stream: Relay address: The relay refused/.test(m) && /Save anyway/.test(m)) && saved.find((x) => x.label === 'main')?.relayUrl === 'rtsp://127.0.0.1:1/relayc_new'
      && saved.find((x) => x.label === 'sub')?.relayUrl === 'rtsp://127.0.0.1:1/relayc_sub', JSON.stringify({ dialogs, saved: saved.map((x) => [x.label, x.relayUrl]) }));
    check('relay (dialog): no page errors', d.errors.length === 0, d.errors.join(' | '));
    await d.ctx.close();
    // The statistics page: Via says the substream is on the camera because the relay is not playing.
    await v.ctx.close();
    const v2 = await open('/camera-view.html?layout=relayl');   // the save restarted the camera
    await v2.p.waitForTimeout(4000);
    const st = await open('/stats.html');
    await st.p.waitForTimeout(3000);
    const via = await st.p.evaluate(() => {
      const row = [...document.querySelectorAll('tr')].find((r) => r.cells.length > 4 && /Relay test/.test(r.cells[0].textContent) && /sub/.test(r.cells[1].textContent));
      return row ? { text: row.cells[3].textContent.trim(), title: row.cells[3].querySelector('span')?.title || '' } : null;
    });
    const api1 = ((await api('GET', '/api/stats')).sessions || []).find((x) => x.cameraId === 'relayc' && x.variant === 'sub' && !x.compat);
    check('relay: statistics Via says "camera, not relay", with the reason on hover; /api/stats agrees',
      via && via.text === 'camera, not relay' && /relay/i.test(via.title) && api1 && api1.relayWanted && !api1.relay && api1.relayGraces >= 1 && api1.relayFallbacks >= 1,
      JSON.stringify({ via, api: api1 && { relay: api1.relay, relayError: api1.relayError, graces: api1.relayGraces, fallbacks: api1.relayFallbacks } }));
    check('relay (stats): no page errors', st.errors.length === 0, st.errors.join(' | '));
    await st.ctx.close(); await v2.ctx.close();
  } catch (err) {
    check('relay: no exception', false, err.stack);
  } finally {
    await api('DELETE', '/api/layouts/relayl');
    await api('DELETE', '/api/cameras/relayc');
  }
  await browser.close();
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
