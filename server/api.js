'use strict';
/**
 * REST API — everything the dashboard (cameras.html), the view page and the
 * camera wall call.  Endpoints that change things, or that reveal stream URLs
 * (which carry camera passwords), are admin endpoints: open when
 * LOOKY_ADMIN_PASSWORD is unset, Basic-auth protected when it is.
 */

const fs = require('fs');
const path = require('path');
const { sendJson, sendError, readJson, sse, sendFile, checkAuth, checkControl } = require('./http-util');
const { normaliseCamera, normaliseLayout, parseImport, slugify, defaultLayout, DATA_DIR } = require('./config');
const { probe, multicastSetup } = require('./probe');
const { discover, lookupMulticast, streamKey, sharedGroups } = require('./onvif');
const { scan } = require('./scan');
const { redact, hostOf, clearMulticastMemory } = require('./sources');

const VERSION = require('../package.json').version;

function register(router, ctx) {
  const { store, manager, recorder, hub, info, metrics, lossLog, control } = ctx;
  const admin = (fn) => async (req, res, params, url) => {
    if (!checkAuth(req, res)) return;
    return fn(req, res, params, url);
  };

  /* --- info / stats ------------------------------------------------------- */

  router.get('/api/health', (req, res) => sendJson(res, 200, { ok: true }));

  router.get('/api/info', (req, res) => {
    const s = store.settings;
    sendJson(res, 200, {
      name: 'LookyLooky', version: VERSION, startedAt: info.startedAt,
      mjpegEnabled: s.mjpeg.enabled !== false,
      webcodecs: {
        bufferMs: s.webcodecs.bufferMs, maxFullMotionPanes: s.webcodecs.maxFullMotionPanes,
        lowDelayCanvas: s.webcodecs.lowDelayCanvas === true,
        audioBitrate: s.webcodecs.audioBitrate, audioChannels: s.webcodecs.audioChannels,
        qualityPolicy: s.webcodecs.qualityPolicy || 'sub', mainMinWidth: s.webcodecs.mainMinWidth || 1280,
      },
      httpPort: info.publicHttpPort, httpsPort: info.publicHttpsPort,
      tls: info.tls, authRequired: !!process.env.LOOKY_ADMIN_PASSWORD,
    });
  });

  /** ?viewers=1 adds every connected viewer, ?history=1 the last 30 min of host samples. */
  router.get('/api/stats', (req, res, params, url) => {
    const st = manager.stats();
    const q = url ? url.searchParams : new URLSearchParams();
    if (q.has('viewers') && !checkAuth(req, res)) return;  // addresses and browsers: admin only
    sendJson(res, 200, {
      at: Date.now(),
      activeStreams: st.activeStreams,
      totalClients: hub.viewers.size,
      memory: { app: process.memoryUsage(), ffmpeg: manager.ffmpegMemory() },
      uptime: process.uptime(),
      processes: st.processes,
      host: metrics ? metrics.latest : null,
      sessions: st.sessions,
      mjpeg: st.mjpeg,
      recording: recorder.activeInfo(),
      viewers: q.has('viewers') ? [...hub.viewers].map((v) => v.info()) : undefined,
      history: q.has('history') && metrics ? metrics.history : undefined,
    });
  });

  /** Packet loss per stream and minute over the last 24 h (loss-log.js). */
  router.get('/api/loss-history', (req, res) => sendJson(res, 200, { at: Date.now(), rows: lossLog ? lossLog.rows : [] }));

  /* --- cameras ------------------------------------------------------------ */

  router.get('/api/cameras', (req, res) => sendJson(res, 200, { cameras: manager.list() }));

  /** Test every source; returns [{label, ok, error, width, height, videoCodec}]. */
  async function testSources(cam) {
    return Promise.all(cam.sources.map(async (src) => {
      const r = await probe(src, store.settings, { key: `${cam.id}/${src.label}`, timeoutMs: 12000 });
      if (r.ok) manager.updateVariant(cam.id, src.label, { ...r, probedAt: Date.now() });
      // A DVR address that doesn't play fails the test even when the camera
      // itself does: the stream would run, but never from the recorder.
      // The same for a relay address (relay first, sources.js).
      const below = r.ok ? (r.dvr ? ' (the DVR plays)' : ' (the camera itself plays)') : '';
      if (r.relayError) return { label: src.label, ok: false, error: `Relay address: ${r.relayError}${below}`, note: r.note || null, multicast: false, dvr: false, relay: false, width: r.width || null, height: r.height || null, videoCodec: r.videoCodec || null, audioCodec: r.audioCodec || null };
      if (r.dvrError) return { label: src.label, ok: false, error: `DVR address: ${r.dvrError}${r.ok ? ' (the camera itself plays)' : ''}`, note: r.note || null, multicast: false, dvr: false, relay: false, width: r.width || null, height: r.height || null, videoCodec: r.videoCodec || null, audioCodec: r.audioCodec || null };
      return { label: src.label, ok: r.ok, error: r.error || null, note: r.note || null, multicast: !!r.multicast, dvr: !!r.dvr, relay: !!r.relay, width: r.width || null, height: r.height || null, videoCodec: r.videoCodec || null, audioCodec: r.audioCodec || null };
    }));
  }

  router.post('/api/cameras', admin(async (req, res) => {
    const body = await readJson(req);
    const cam = normaliseCamera(body);
    if (manager.camera(cam.id)) return sendError(res, 409, `A camera with id '${cam.id}' already exists`);
    if (!body.force) {
      const results = await testSources(cam);
      if (results.some((r) => !r.ok)) return sendJson(res, 422, { code: 'STREAM_TEST_FAILED', error: 'The stream could not be played', results });
    }
    manager.add(cam);
    sendJson(res, 201, { camera: cam });
  }));

  /**
   * Retry multicast where streams fell back to unicast (after fixing the
   * network), without dropping viewers: running streams swap make-before-break
   * and the rest use multicast at their next start.  Body {cameraId?, variant?}
   * narrows it; empty means every stream.
   */
  router.post('/api/multicast/retry', admin(async (req, res) => {
    const body = await readJson(req).catch(() => ({})) || {};
    const streams = [];
    for (const s of manager.sessions.values()) {
      if (body.cameraId && s.cameraId !== body.cameraId) continue;
      if (body.variant && s.label !== body.variant) continue;
      const onUnicast = s.state === 'live' && !!s.active && !s.active.multicast;
      if (s.retryMulticast()) streams.push({ cameraId: s.cameraId, variant: s.label, swapping: onUnicast });
    }
    clearMulticastMemory(body.cameraId ? `${body.cameraId}/${body.variant || ''}` : '');
    console.log(`[api] multicast retry: ${streams.filter((x) => x.swapping).length} swapping, ${streams.length} reset`);
    sendJson(res, 200, { retried: streams.length, swapping: streams.filter((x) => x.swapping).length, streams });
  }));

  router.post('/api/cameras/recycle', admin((req, res) => {
    const r = manager.recycle();
    console.log(`[api] recycle: ${JSON.stringify(r)}`);
    sendJson(res, 200, r);
  }));

  router.post('/api/cameras/import', admin(async (req, res) => {
    const body = await readJson(req);
    const files = [];
    if (Array.isArray(body.files)) for (const f of body.files) files.push({ name: f.name || 'upload', text: String(f.content || '') });
    if (body.path) {
      const p = String(body.path);
      if (!fs.existsSync(p)) return sendError(res, 400, `Nothing at ${p} inside the container. Mount the folder (e.g. ./import:/import) or upload the files instead.`);
      if (fs.statSync(p).isDirectory()) {
        for (const n of fs.readdirSync(p)) {
          if (!/\.(xml|json)$/i.test(n)) continue;
          files.push({ name: n, text: fs.readFileSync(path.join(p, n), 'utf8') });
        }
      } else files.push({ name: path.basename(p), text: fs.readFileSync(p, 'utf8') });
    }
    if (!files.length) return sendError(res, 400, 'No files to import (cameras.xml, camera-layouts.xml, cameras.json or a LookyLooky export)');
    sendJson(res, 200, importFiles(files, { applySettings: body.applySettings !== false }));
  }));

  router.get('/api/export', admin((req, res) => {
    const body = JSON.stringify({ exportedAt: new Date().toISOString(), version: VERSION, settings: store.settings, cameras: store.cameras, layouts: store.layouts }, null, 2);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="lookylooky-export.json"' });
    res.end(body);
  }));

  router.post('/api/cameras/batch', admin(async (req, res) => {
    const body = await readJson(req);
    const items = Array.isArray(body.items) ? body.items : [];
    const emit = sse(res);
    let closed = false;
    req.on('close', () => { closed = true; });
    for (const item of items) {
      if (closed) break;
      await batchOne(item, body.group || '', emit).catch((err) => emit('item', { key: item.key, stage: 'failed', error: err.message }));
    }
    emit('done', { count: items.length });
    res.end();
  }));

  function nextCameraId() {
    const nums = store.cameras.map((c) => parseInt(String(c.id).replace(/\D/g, ''), 10) || 0);
    let n = Math.max(0, ...nums) + 1;
    while (manager.camera(`cam-${String(n).padStart(2, '0')}`)) n++;
    return `cam-${String(n).padStart(2, '0')}`;
  }

  async function batchOne(item, group, emit) {
    const key = item.key || item.ip;
    const transport = ['udp', 'multicast'].includes(item.transport) ? item.transport : 'tcp';
    let sources = Array.isArray(item.sources) && item.sources.length
      ? item.sources.map((s) => ({ label: s.label, url: s.url, transport: s.transport || transport, multicastUrl: s.multicastUrl, dvrUrl: s.dvrUrl, relayUrl: s.relayUrl })) : null;
    let note = null;
    if (!sources && item.user) {
      emit('item', { key, stage: 'discovering' });
      try {
        const d = await discover({ host: item.ip, port: item.onvifPort || 80, user: item.user, pass: item.pass });
        if (d.suggested.main) {
          sources = [{ label: 'main', url: d.suggested.main, transport, multicastUrl: d.suggested.mainMulticast || undefined }];
          if (d.suggested.sub) sources.push({ label: 'sub', url: d.suggested.sub, transport, multicastUrl: d.suggested.subMulticast || undefined });
        }
      } catch (err) {
        note = `ONVIF: ${err.message}`;
        if (err.auth) {
          return emit('item', { key, stage: 'failed', error: err.message, note: null, sources: null });
        }
      }
    }
    if (!sources) {
      const cred = item.user ? `${encodeURIComponent(item.user)}:${encodeURIComponent(item.pass || '')}@` : '';
      const p = String(item.path || '/stream1');
      sources = [{ label: 'main', url: `rtsp://${cred}${item.ip}:554${p.startsWith('/') ? p : '/' + p}`, transport }];
      note = (note ? note + ' · ' : '') + `tried the fallback path ${p}`;
    }
    const mainUrl = sources[0].url;
    const dup = store.cameras.find((c) => c.sources.some((s) => s.url === mainUrl));
    if (dup) return emit('item', { key, stage: 'failed', duplicate: true, error: `Already added as ${dup.id}` });

    const id = nextCameraId();
    const cam = normaliseCamera({ id, name: item.name || `Camera ${String(item.ip).split('.').pop()}`, group, sources });
    let results = [];
    let warning = null;
    if (!item.force) {
      emit('item', { key, stage: 'testing' });
      results = await testSources(cam);
      const main = results.find((r) => r.label === 'main');
      if (!main || !main.ok) {
        return emit('item', { key, stage: 'failed', error: main ? `Main stream: ${main.error}` : 'No main stream', results, sources, note });
      }
      const badSub = results.find((r) => r.label === 'sub' && !r.ok);
      if (badSub) {
        cam.sources = cam.sources.filter((s) => s.label !== 'sub');
        warning = `substream did not play (${badSub.error}) — added without it`;
      }
    }
    manager.add(cam);
    emit('item', { key, stage: 'added', id: cam.id, forced: !!item.force, results, warning, note });
  }

  router.get('/api/cameras/:id', admin((req, res, { id }) => {
    const cam = manager.camera(id);
    if (!cam) return sendError(res, 404, `No camera '${id}'`);
    sendJson(res, 200, { ...cam, ...manager.list().find((c) => c.id === id), sources: cam.sources });
  }));

  router.put('/api/cameras/:id', admin(async (req, res, { id }) => {
    const body = await readJson(req);
    const existing = manager.camera(id);
    if (!existing) return sendError(res, 404, `No camera '${id}'`);
    const candidate = normaliseCamera({ ...existing, ...body, id });
    const changed = JSON.stringify(candidate.sources) !== JSON.stringify(existing.sources);
    if (changed && !body.force) {
      const results = await testSources(candidate);
      if (results.some((r) => !r.ok)) return sendJson(res, 422, { code: 'STREAM_TEST_FAILED', error: 'The stream could not be played', results });
    }
    sendJson(res, 200, { camera: manager.update(id, body) });
  }));

  router.delete('/api/cameras/:id', admin((req, res, { id }) => {
    manager.remove(id);
    sendJson(res, 200, { ok: true });
  }));

  router.post('/api/cameras/:id/:action', admin((req, res, { id, action }) => {
    sendJson(res, 200, manager.control(id, action));
  }));

  /* --- layouts ------------------------------------------------------------ */

  router.get('/api/layouts', (req, res) => {
    if (!store.layouts.length) { store.layouts.push(defaultLayout()); store.saveLayouts(); }
    sendJson(res, 200, { layouts: store.layouts });
  });

  router.post('/api/layouts', admin(async (req, res) => {
    const body = await readJson(req);
    const layout = normaliseLayout({ ...body, id: body.id && !store.layouts.some((l) => l.id === body.id) ? body.id : `layout-${Date.now()}` });
    store.layouts.push(layout);
    store.saveLayouts();
    sendJson(res, 201, { layout });
  }));

  router.put('/api/layouts/:id', admin(async (req, res, { id }) => {
    const body = await readJson(req);
    const l = store.layouts.find((x) => x.id === id);
    if (!l) return sendError(res, 404, `No layout '${id}'`);
    Object.assign(l, normaliseLayout({ ...l, ...body, id }));
    store.saveLayouts();
    sendJson(res, 200, { layout: l });
  }));

  router.delete('/api/layouts/:id', admin((req, res, { id }) => {
    if (store.layouts.length <= 1) return sendError(res, 400, 'Cannot delete the last layout');
    const i = store.layouts.findIndex((x) => x.id === id);
    if (i < 0) return sendError(res, 404, `No layout '${id}'`);
    store.layouts.splice(i, 1);
    store.saveLayouts();
    sendJson(res, 200, { ok: true });
  }));

  /* --- control (C4 switches a room's main camera; control.js) --------------- */

  if (control) {
    // Bearer LOOKY_CONTROL_TOKEN or the admin password; the reads too (screens carry browser addresses).
    const ctl = (fn) => async (req, res, params, url) => {
      if (!checkControl(req, res)) return;
      return fn(req, res, params, url);
    };
    const body = async (req) => { const b = await readJson(req); return b && typeof b === 'object' ? b : {}; };
    router.get('/api/control/layouts', ctl((req, res) => sendJson(res, 200, { layouts: control.layoutsInfo() })));
    router.get('/api/control/screens', ctl((req, res) => sendJson(res, 200, { screens: control.screensInfo() })));
    router.post('/api/control/layouts/:layout/show', ctl(async (req, res, { layout }) => sendJson(res, 200, await control.show({ layout }, await body(req)))));
    router.post('/api/control/screens/:name/show', ctl(async (req, res, { name }) => sendJson(res, 200, await control.show({ screen: name }, await body(req)))));
    router.post('/api/control/screens/:name/layout', ctl(async (req, res, { name }) => sendJson(res, 200, await control.switchLayout(name, await body(req)))));
  }

  /* --- settings ------------------------------------------------------------ */

  const getSettings = admin((req, res) => sendJson(res, 200, store.settings));
  const putSettings = admin(async (req, res) => {
    const body = await readJson(req);
    // A checkbox setting: keep it a real boolean whatever the client sent.
    if (body && body.webcodecs && body.webcodecs.lowDelayCanvas !== undefined) {
      const v = body.webcodecs.lowDelayCanvas;
      body.webcodecs.lowDelayCanvas = v === true || v === 'true' || v === 1;
    }
    store.saveSettings(body);
    manager.applyKeepWarm();
    sendJson(res, 200, { ok: true, settings: store.settings, message: 'Settings saved. Changes apply as each stream next starts (Recycle Cameras applies them now).' });
  });
  router.get('/api/camera-settings', getSettings);
  router.put('/api/camera-settings', putSettings);
  router.get('/api/settings', getSettings);
  router.put('/api/settings', putSettings);

  /* --- recordings ---------------------------------------------------------- */

  router.get('/api/recordings', (req, res) => sendJson(res, 200, { active: recorder.activeInfo(), files: recorder.list(), lastError: recorder.lastError }));
  router.post('/api/recordings/start', admin(async (req, res) => {
    const body = await readJson(req);
    sendJson(res, 200, { active: await recorder.start(body) });
  }));
  router.post('/api/recordings/stop', admin(async (req, res) => {
    const filename = await recorder.stop();
    sendJson(res, 200, { ok: true, filename });
  }));
  router.get('/api/recordings/file/:name', admin((req, res, { name }, url) => {
    const p = recorder.resolve(name);
    if (!p) return sendError(res, 404, 'No such recording');
    sendFile(req, res, p, { download: url.searchParams.has('dl') });
  }));
  router.delete('/api/recordings/file/:name', admin((req, res, { name }) => {
    recorder.remove(name);
    sendJson(res, 200, { ok: true });
  }));

  /* --- discovery ------------------------------------------------------------ */

  router.post('/api/discover', admin(async (req, res) => {
    const b = await readJson(req);
    try {
      sendJson(res, 200, await discover({ host: String(b.host || '').trim(), port: Number(b.port) || 80, user: b.user || '', pass: b.pass || '' }));
    } catch (err) {
      sendJson(res, 200, { error: err.message, streams: [] });
    }
  }));

  /**
   * Multicast for cameras already set up.  Body:
   *   { ids?: [...] (default every camera with an RTSP stream), onvifPort?: 80,
   *     enable?: false (true also switches the streams that can use it to transport 'multicast') }
   * Each RTSP stream is checked twice: over ONVIF (its multicast URI and the
   * group configured there) and by asking the camera for it in RTSP (the
   * group it really sends to, or why it won't; probe.js).  Streams on
   * another stream's group and port are reported as `shared` and never
   * switched: every receiver of that group would get both streams mixed.
   * ONVIF's multicast URI is stored when it is a different stream address
   * and the camera accepted it.  Answers { results: [{ id, name, onvifError?,
   * sources: [{label, matched, profileName, multicast, rtsp, shared, changed}] }] }.
   */
  router.post('/api/multicast/lookup', admin(async (req, res) => {
    const b = await readJson(req);
    const wanted = Array.isArray(b.ids) && b.ids.length ? new Set(b.ids.map(String)) : null;
    const cams = store.cameras.filter((c) => (!wanted || wanted.has(c.id))
      && c.sources.some((s) => s.type === 'rtsp'));
    const port = Number(b.onvifPort) || 80;
    const checked = [];
    let next = 0;
    const worker = async () => {
      while (next < cams.length) {
        const cam = cams[next++];
        let found = null, onvifError = null;
        try { found = await lookupMulticast(cam, { port }); } catch (err) { onvifError = err.message; }
        const streams = [];
        for (const src of cam.sources.filter((s) => s.type === 'rtsp')) {
          const f = (found && found.sources.find((x) => x.label === src.label)) || null;
          const onvifUrl = f && f.multicast && f.multicast.rtspUrl;
          // ONVIF's multicast URI when it names another stream address, else the stored one.
          const multicastUrl = onvifUrl && streamKey(onvifUrl) !== streamKey(src.url) ? onvifUrl : src.multicastUrl;
          streams.push({ src, f, multicastUrl, rtsp: await multicastSetup({ ...src, multicastUrl }, store.settings) });
        }
        checked.push({ cam, onvifError, streams });
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, cams.length) }, worker));
    checked.sort((a, b2) => store.cameras.indexOf(a.cam) - store.cameras.indexOf(b2.cam));

    const shared = sharedGroups(checked.flatMap(({ cam, streams }) => streams.filter((s) => s.rtsp.ok)
      .map((s) => ({ key: `${cam.id}/${s.src.label}`, address: s.rtsp.address, port: s.rtsp.port }))));
    const results = checked.map(({ cam, onvifError, streams }) => {
      const r = { id: cam.id, name: cam.name, sources: [] };
      if (onvifError) r.onvifError = onvifError;
      let changed = false;
      const sources = cam.sources.map((src) => {
        const s = streams.find((x) => x.src === src);
        if (!s) return src;
        const out = { ...src };
        const others = shared.get(`${cam.id}/${src.label}`) || [];
        if (s.rtsp.ok && s.multicastUrl && s.multicastUrl !== src.multicastUrl) out.multicastUrl = s.multicastUrl;
        if (b.enable && s.rtsp.ok && !others.length) out.transport = 'multicast';
        const c = JSON.stringify(out) !== JSON.stringify(src);
        changed = changed || c;
        r.sources.push({ label: src.label, matched: s.f ? s.f.matched : null, profileName: s.f ? s.f.profileName : null,
          multicast: s.f && s.f.multicast ? { ...s.f.multicast, rtspUrl: s.f.multicast.rtspUrl ? redact(s.f.multicast.rtspUrl) : '' } : null,
          rtsp: s.rtsp, shared: others, changed: c });
        return out;
      });
      if (changed) manager.update(cam.id, { sources });
      return r;
    });
    sendJson(res, 200, { results });
  }));

  router.get('/api/scan', admin(async (req, res, params, url) => {
    const base = url.searchParams.get('base') || '';
    if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(base)) return sendError(res, 400, 'base must be three octets, e.g. 192.168.1');
    const start = parseInt(url.searchParams.get('start'), 10) || 1;
    const end = parseInt(url.searchParams.get('end'), 10) || 254;
    const emit = sse(res);
    const signal = { aborted: false };
    req.on('close', () => { signal.aborted = true; });
    await scan(base, start, end, emit, signal);
    res.end();
  }));

  /* --- MJPEG / snapshot ---------------------------------------------------- */

  router.get('/stream/:id/mjpeg', (req, res, { id }) => {
    if (store.settings.mjpeg.enabled === false) return sendError(res, 404, 'The MJPEG endpoint is switched off in settings');
    const cam = manager.camera(id);
    if (!cam || !cam.enabled) return sendError(res, 404, `Camera '${id}' not found or stopped`);
    manager.mjpeg(id).addHttp(req, res);
  });

  router.get('/stream/:id/snapshot', async (req, res, { id }) => {
    if (store.settings.mjpeg.enabled === false) return sendError(res, 404, 'The MJPEG endpoint is switched off in settings');
    const cam = manager.camera(id);
    if (!cam || !cam.enabled) return sendError(res, 404, `Camera '${id}' not found or stopped`);
    const jpeg = await manager.mjpeg(id).snapshot(12000);
    if (!jpeg) return sendError(res, 504, 'No picture from the camera yet');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.end(jpeg);
  });

  /* --- import ---------------------------------------------------------------- */

  function importFiles(files, { applySettings = true } = {}) {
    let added = 0, updated = 0, lAdded = 0, lUpdated = 0, settingsApplied = false;
    const errors = [];
    const touched = [];
    for (const f of files) {
      let parsed;
      try { parsed = parseImport(f.name, f.text); } catch (err) { errors.push(err.message); continue; }
      for (const c of parsed.cameras) {
        try {
          const cam = normaliseCamera(c);
          const existing = manager.camera(cam.id);
          if (existing) { manager.update(cam.id, cam); updated++; } else { store.cameras.push(cam); added++; }
          touched.push(cam.id);
        } catch (err) { errors.push(`${f.name}: ${err.message}`); }
      }
      for (const l of parsed.layouts) {
        const layout = normaliseLayout(l);
        const i = store.layouts.findIndex((x) => x.id === layout.id);
        if (i >= 0) { store.layouts[i] = layout; lUpdated++; } else { store.layouts.push(layout); lAdded++; }
      }
      if (parsed.settings && applySettings) { store.saveSettings(parsed.settings); settingsApplied = true; }
    }
    store.saveCameras();
    store.saveLayouts();
    for (const id of touched) { const c = manager.camera(id); if (c) manager.probeCamera(c); }
    manager.applyKeepWarm();
    const parts = [`${added} camera(s) added, ${updated} updated`, `${lAdded} layout(s) added, ${lUpdated} updated`];
    if (settingsApplied) parts.push('engine settings applied');
    if (errors.length) parts.push(`problems: ${errors.join('; ')}`);
    return { message: `Imported: ${parts.join(' · ')}.`, added, updated, layoutsAdded: lAdded, layoutsUpdated: lUpdated, errors };
  }

  return { importFiles };
}

module.exports = { register, VERSION, redact, hostOf, slugify, DATA_DIR };
