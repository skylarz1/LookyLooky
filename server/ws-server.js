'use strict';
/**
 * The media WebSocket: /cameras/stream (also answered at / and /stream for
 * clients written against the camera server's socket root).
 *
 * One socket carries one subscription — a pane opens its own.  Client → server
 * messages are JSON:
 *
 *   { action: 'subscribe', cameraId, quality?, audio?: 'opus'|'pcm'|'none', audioEnabled?: bool, compat?: bool }
 *        compat: this browser cannot decode the stream's codec; send the
 *        H.264 copy (compat-copy.js).  Ignored for H.264 streams.  When
 *        settings.compat.maxCopies are running the answer is
 *        { type: 'compat-full', cameraId, quality, codec } and nothing is sent.
 *   { action: 'unsubscribe' }
 *   { action: 'audio', enabled: bool }       start/stop sending audio to this pane
 *   { action: 'subscribeThumb', cameraId }   JPEG thumbnail tier
 *   { action: 'unsubscribeThumb' }
 *   { action: 'ping', c? }                   pong carries `mono`, the server clock video PTS use (ms)
 *   { action: 'report', fps, dropped, … }     what the pane got, every 5 s (statistics page)
 *
 * Server → client: JSON acks ({ type:'subscribed' | 'error', … }) and the
 * binary messages in protocol.js.  A socket that never subscribes is fine:
 * the dashboard keeps one open so the server can count connected browsers.
 *
 * CONTROL CHANNEL (server/control.js; the HTTP side is /api/control/…, see the
 * README "Control API").  A wall or view page opens one more socket here and
 * registers as a "screen"; C4 then switches what it shows.  A control socket
 * carries JSON only: it never subscribes to video (subscribe is refused) and
 * protocol.js is not used on it.
 *
 * Page → server:
 *   { action: 'control-hello', screen: <name>|null, page: 'wall'|'view',
 *     layout: <layout id or name>, mainCameraId: <id>|null }
 *       on open, and again after every reconnect.  `screen` is the page's
 *       &screen= name (compared case-insensitively, at most 64 characters);
 *       pages without one register too.  Sending it again on the same socket
 *       re-registers.  Registering needs no login (like the rest of this
 *       socket); past 500 open screens or 500 names the server answers
 *       { type: 'error', message } instead.
 *   { action: 'control-state', layout?, mainCameraId?, manual: bool }
 *       whenever the page's layout or main camera changes; manual: true when a
 *       GM tap did it.  Moving to another layout replays that layout's last
 *       command (see below).
 *   { action: 'control-result', id, applied: bool, pending?: bool, reason?: string }
 *       the answer to every control-show / control-layout, replays included.
 *       applied: true = done (pending: true = accepted, still loading);
 *       applied: false + reason = not done, in words for a person
 *       ("plain grid has no main pane", "camera not in this layout").
 *       The HTTP caller waits about 2 s for it, then lists the page as "no answer".
 *
 * Server → page:
 *   { type: 'control-show', id, cameraId, hold?, source?, event?, replay? }
 *       put cameraId in the main pane (the wall's large pane, or the featured
 *       panel of a view board on a featured layout).  It stays until the next
 *       command or a GM tap.  hold (seconds): after that long, go back to the
 *       camera that was main before, unless another command or a GM tap came
 *       in meanwhile.  A command always wins over an earlier GM tap.
 *   { type: 'control-layout', id, layout, source?, event?, replay? }
 *       switch the page to layout (a layout id).
 *   source / event: the caller's labels ("c4", "objective 7 unlocked"), for display.
 *   replay: true = not a new command, sent right after control-hello:
 *       1. the last control-layout for the page's screen name, when the page is
 *          on another layout;
 *       2. then the newer of the last control-show for the layout the page
 *          will be on and the last control-show for its name (a control-layout
 *          for the name clears the name's control-show).  When 1 was sent, 2
 *          is for the new layout and arrives right after it: apply it once the
 *          layout is up.  The page's control-state for that move replays
 *          nothing more.
 *       A page that moves to another layout any other way gets step 2 for the
 *       new layout.  A replayed hold is the time left, and a command whose hold
 *       already ran out is not replayed.  The hold of a replay runs from the
 *       reloaded page's own state: "the camera that was main before" is the
 *       page's default main camera, not what it showed before the command.
 *
 * Commands are remembered in memory only (not across a restart).
 */

const { WebSocketServer } = require('ws');
const P = require('./protocol');
const { SOFT_CAP, HARD_CAP } = require('./stream-session');

const THUMB_CAP = 512 * 1024;
const nowMs = () => Number(process.hrtime.bigint() / 1000n) / 1000;  // stream-session's PTS clock
let nextId = 1;

/**
 * A viewer's report, reduced to the fields and types the statistics page shows.
 * Sent by webcodecsClient.js `_sendReport` every 5 s; in /api/stats?viewers=1 as `viewers[].report`.
 * The decoder fields (what /stats shows in a viewer's Notes):
 *   path            'webcodecs' | 'mse' (the <video> fallback) | 'h264-copy' (the server's H.264 copy) — what decodes now
 *   software        true when WebCodecs runs without hardware decode
 *   codec, mseCodec the stream's codec string, and what <video> would be asked for (null: <video> can't play it)
 *   decoderOutputs  frames the VideoDecoder has put out since the pane started
 *   decoderError    the last decoder or <video> error, e.g. "EncodingError: Decoding error." (≤ 120 chars, null: none)
 *   cantDecode      true while the pane shows "Can't play this camera here": data arrives, nothing is left to try,
 *                   and no frame was drawn
 */
function cleanReport(msg) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const spread = (o) => (o && typeof o === 'object' ? { p50: num(o.p50), p95: num(o.p95), max: num(o.max) } : null);
  const out = { at: Date.now() };
  const text = (v, n) => (typeof v === 'string' && v ? v.slice(0, n) : null);
  for (const k of ['fps', 'dropped', 'decodeQueue', 'videoQueue', 'reanchors', 'inputShed', 'pausedDrops', 'rebuilds', 'rttMs', 'decoderOutputs']) out[k] = num(msg[k]);
  out.software = msg.software === true;
  out.mse = msg.mse === true;
  out.compat = msg.compat === true;
  out.cantDecode = msg.cantDecode === true;
  out.path = ['webcodecs', 'mse', 'h264-copy'].includes(msg.path) ? msg.path : null;
  out.codec = text(msg.codec, 40);
  out.mseCodec = text(msg.mseCodec, 40);
  out.decoderError = text(msg.decoderError, 120);
  out.visible = msg.visible !== false;
  out.arrival = spread(msg.arrival);
  out.render = spread(msg.render);
  return out;
}

class Viewer {
  constructor(ws, hub, req) {
    this.ws = ws;
    this.hub = hub;
    this.id = nextId++;
    this.addr = req.socket.remoteAddress;
    this.forwardedFor = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
    this.userAgent = String(req.headers['user-agent'] || '').slice(0, 200);
    this.skips = 0;
    this.report = null;
    this.session = null;
    this.thumb = null;
    this.configSent = false;
    this.skipping = false;
    this.audioMode = 'opus';
    this.audioOn = true;
    this.bytesOut = 0;
    this.connectedAt = Date.now();
    this.screen = null;   // set once the socket sent control-hello (control channel)
  }

  send(buf) {
    if (this.ws.readyState !== 1) return;
    this.ws.send(buf, { binary: typeof buf !== 'string' });
    this.bytesOut += buf.length;
    if (this.session) this.session.stats.bytesOut += buf.length;
  }

  json(obj) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }

  close(code, reason) { try { this.ws.close(code, reason); } catch { /* already closing */ } }

  detach() { this.session = null; this.configSent = false; }

  /** Config, then (on a fresh join) the cached GOP flagged as catch-up. */
  sendConfig(session, catchup = false) {
    this.send(session.videoConfigMsg);
    if (this.audioMode === 'opus' && session.audioConfigMsg) this.send(session.audioConfigMsg);
    this.configSent = true;
    this.skipping = false;
    if (catchup) for (const m of session.gop) this.send(P.asCatchup(m));
  }

  sendVideo(msg, isKey, session) {
    if (!this.configSent) return;
    const buffered = this.ws.bufferedAmount;
    if (buffered > HARD_CAP) {
      session.stats.kicks++;
      this.close(1013, 'slow consumer');
      return;
    }
    if (this.skipping) {
      if (!isKey || buffered > SOFT_CAP / 2) return;
      this.skipping = false;
    } else if (buffered > SOFT_CAP) {
      this.skipping = true;
      this.skips++;
      session.stats.skips++;
      return;
    }
    this.send(msg);
  }

  sendAudio(msg) {
    if (!this.configSent || !this.audioOn || this.ws.bufferedAmount > SOFT_CAP) return;
    this.send(msg);
  }

  sendJpeg(msg) {
    if (this.ws.bufferedAmount > THUMB_CAP) return;
    this.send(msg);
  }

  /**
   * For /api/stats.  `queueMs` is the socket backlog in time at the stream's
   * bitrate: the lag this server is adding.  The delays from the viewer's
   * report have the stream's own input delay (ptsLagMs) taken off, so they
   * are server -> arrival and server -> screen.
   */
  info() {
    const s = this.session;
    const r = this.report && Date.now() - this.report.at < 15000 ? this.report : null;
    const buffered = this.ws.bufferedAmount;
    const bps = s ? s._bpsSample.bps / Math.max(1, s.clients.size) : 0;
    const minus = (spread) => {
      if (!spread || s?.ptsLagMs == null) return null;
      const o = {};
      for (const k of ['p50', 'p95', 'max']) o[k] = spread[k] == null ? null : Math.round(spread[k] - s.ptsLagMs);
      return o;
    };
    return {
      id: this.id, addr: this.forwardedFor || this.addr, userAgent: this.userAgent,
      connectedAt: this.connectedAt, cameraId: s?.cameraId || (this.thumb ? this.thumb.cameraId : null),
      variant: s ? s.label : (this.thumb ? 'thumb' : null), compat: !!s?.compat,
      bytesOut: this.bytesOut, queueKB: Math.round(buffered / 1024),
      queueMs: bps > 0 ? Math.round((buffered / bps) * 1000) : 0,
      skipping: this.skipping, skips: this.skips,
      report: r && { ...r, arrival: minus(r.arrival), render: minus(r.render) },
    };
  }

  unsubscribe() {
    if (this.session) { this.session.removeClient(this); this.session = null; }
    if (this.thumb) { this.thumb.removeClient(this); this.thumb = null; }
    this.configSent = false;
  }

  onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const mgr = this.hub.manager;
    if (this.screen && (msg.action === 'subscribe' || msg.action === 'subscribeThumb')) {
      this.json({ type: 'error', message: 'This is a control socket: open another one for video' });
      return;
    }
    switch (msg.action) {
      case 'subscribe': {
        this.unsubscribe();
        const cam = mgr.camera(msg.cameraId);
        if (!cam) {
          this.json({ type: 'error', message: `Unknown camera '${msg.cameraId}'` });
          this.send(P.streamError(`Unknown camera '${msg.cameraId}'`));
          return;
        }
        if (!cam.enabled) { this.send(P.streamError('The camera is stopped')); return; }
        this.audioMode = ['opus', 'pcm', 'none'].includes(msg.audio) ? msg.audio : 'opus';
        this.audioOn = msg.audioEnabled !== false;
        let session = mgr.session(cam.id, msg.quality);
        if (!session) { this.send(P.streamError('The camera has no stream configured')); return; }
        if (msg.compat === true) {
          const c = mgr.compatSession(cam.id, session.label);
          if (c.full) { this.json({ type: 'compat-full', cameraId: cam.id, quality: session.label, codec: c.codec }); return; }
          if (c.session) session = c.session;
        }
        this.session = session;
        this.json({ type: 'subscribed', cameraId: cam.id, quality: session.label, compat: !!session.compat });
        session.addClient(this);
        break;
      }
      case 'unsubscribe':
        this.unsubscribe();
        this.json({ type: 'unsubscribed' });
        break;
      case 'audio':
        this.audioOn = !!msg.enabled;
        break;
      case 'subscribeThumb': {
        this.unsubscribe();
        const cam = mgr.camera(msg.cameraId);
        if (!cam || !cam.enabled) { this.json({ type: 'error', message: 'camera unavailable' }); return; }
        this.thumb = mgr.mjpeg(cam.id);
        this.thumb.addClient(this);
        this.json({ type: 'subscribed', cameraId: cam.id, quality: 'thumb' });
        break;
      }
      case 'unsubscribeThumb':
        this.unsubscribe();
        break;
      case 'ping':
        this.json({ type: 'pong', t: Date.now(), mono: nowMs(), c: typeof msg.c === 'number' ? msg.c : undefined });
        break;
      case 'report':
        this.report = cleanReport(msg);
        break;
      case 'control-hello':
        if (!this.hub.control) return;
        this.unsubscribe();
        try { this.screen = this.hub.control.hello(this, msg, this.screen); }
        catch (err) { this.json({ type: 'error', message: err.message }); }
        break;
      case 'control-state':
        if (this.screen) this.hub.control.state(this.screen, msg);
        break;
      case 'control-result':
        if (this.screen) this.hub.control.result(this.screen, msg);
        break;
      default:
        break;
    }
  }
}

class StreamHub {
  constructor(manager, { allowedOrigins, control = null } = {}) {
    this.manager = manager;
    this.control = control;   // control.js: screens and commands (null = no control channel)
    this.viewers = new Set();
    this.allowedOrigins = allowedOrigins;
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 });
    this.wss.on('connection', (ws, req) => {
      const v = new Viewer(ws, this, req);
      this.viewers.add(v);
      ws.on('message', (data, isBinary) => { if (!isBinary) v.onMessage(data.toString()); });
      ws.on('close', () => {
        v.unsubscribe();
        this.viewers.delete(v);
        if (v.screen) this.control.drop(v.screen);
      });
      ws.on('error', () => { /* close follows */ });
    });
  }

  /** Attach to an http(s) server's upgrade event. */
  attach(server) {
    server.on('upgrade', (req, socket, head) => {
      const path = (req.url || '/').split('?')[0];
      if (!['/cameras/stream', '/stream', '/'].includes(path)) { socket.destroy(); return; }
      if (this.allowedOrigins && req.headers.origin && !this.allowedOrigins.includes('*')) {
        let host = '';
        try { host = new URL(req.headers.origin).host; } catch { /* ignore */ }
        const same = host === req.headers.host;
        if (!same && !this.allowedOrigins.includes(req.headers.origin)) { socket.destroy(); return; }
      }
      // Low latency: never let Nagle hold a frame back.
      socket.setNoDelay(true);
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
    });
  }

  closeAll(code = 1012, reason = 'recycle') {
    const n = this.viewers.size;
    for (const v of this.viewers) v.close(code, reason);
    return n;
  }
}

module.exports = { StreamHub };
