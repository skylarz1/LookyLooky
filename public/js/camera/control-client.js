/**
 * The page side of the control channel: the wall (camera-wall.js) and the
 * view board (camera-view.html) register as a "screen" and carry out C4's
 * commands.  The messages are documented at the top of server/ws-server.js;
 * server/control.js keeps the registry.  One more socket on /cameras/stream
 * per page, JSON only, never video.  The dashboard does not use this.
 *
 *   new ControlClient({ wsUrl, screen, page: 'wall' | 'view', adapter }).start()
 *
 * The page's adapter:
 *   layout()            the layout id or name the page shows (or is building), or null
 *   mainCameraId()      the camera in the main pane now, or null
 *   defaultCameraId()   the camera the page shows with no command: a replayed
 *                       hold goes back to it (see the ws-server.js header)
 *   show(cameraId, { id, replay, revert })
 *   switchLayout(layoutId, { id, replay })
 *       both return { applied, pending?, reason? } (or a promise of it);
 *       revert: the hold ran out, no answer is sent
 *
 * The page tells the client when its state changes:
 *   mainChanged(how)    how: 'tap' (a GM tap), 'command' (this client's
 *                       command or hold), 'other' (the host page, a layout edit)
 *   layoutChanged()
 *   result(id, r)       a camera accepted as pending that could not be seated
 *
 * Commands are carried out one at a time, in order: a replayed control-layout
 * is applied before the camera command replayed right after it.
 */

const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 10000;

export class ControlClient {
  constructor({ wsUrl, screen = null, page, adapter }) {
    this.wsUrl = wsUrl;
    const name = screen == null ? '' : String(screen).trim();
    this.screen = name === '' ? null : name.slice(0, 64);
    this.page = page === 'wall' ? 'wall' : 'view';
    this.a = adapter;
    this.ws = null;
    this.retryMs = RETRY_MIN_MS;
    this.retryTimer = null;
    this.queue = Promise.resolve();
    this.hold = null;        // { timer, cameraId, revertTo }  revertTo null = the page's default camera
    this.known = { layout: null, main: null };   // what the page shows, as last told
    this.sent = null;        // what the server was last told, on this socket
    this.last = null;        // the last camera command carried out: { sig, movedSince }
    this.stopped = false;
  }

  start() { this._connect(); return this; }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this._cancelHold();
    const ws = this.ws;
    this.ws = null;
    try { if (ws) ws.close(); } catch { /* already closing */ }
  }

  /* --- the socket ---------------------------------------------------------- */

  _connect() {
    if (this.stopped) return;
    let ws;
    try { ws = new WebSocket(this.wsUrl); } catch { this._retry(); return; }
    this.ws = ws;
    ws.onopen = () => {
      this.retryMs = RETRY_MIN_MS;
      this.known = { layout: this._layout(), main: this._main() };
      this.sent = { ...this.known };
      this._send({ action: 'control-hello', screen: this.screen, page: this.page, layout: this.known.layout, mainCameraId: this.known.main });
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return;
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      this._enqueue(() => this._handle(m));
    };
    ws.onerror = () => { /* onclose follows */ };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.sent = null;
      this._retry();
    };
  }

  /** Reconnect, 1 s doubling to 10 s; the hello on the new socket re-registers (and the server replays). */
  _retry() {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._connect(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  _send(obj) {
    const ws = this.ws;
    if (ws == null || ws.readyState !== 1) return false;
    ws.send(JSON.stringify(obj));
    return true;
  }

  _enqueue(fn) {
    this.queue = this.queue.then(fn).catch((err) => console.log('[control] ' + (err && err.message ? err.message : err)));
  }

  _layout() { const l = this.a.layout(); return l == null || l === '' ? null : String(l); }
  _main() { const c = this.a.mainCameraId(); return c == null || c === '' ? null : String(c); }

  /* --- commands -------------------------------------------------------------- */

  async _handle(m) {
    if (m == null || typeof m !== 'object') return;
    if (m.type === 'control-show' && m.cameraId != null) await this._show(m);
    else if (m.type === 'control-layout' && m.layout != null) await this._switchLayout(m);
    else if (m.type === 'error') console.log('[control] ' + m.message);
  }

  async _show(m) {
    const cameraId = String(m.cameraId);
    const sig = JSON.stringify([cameraId, m.source || null, m.event || null]);

    // A reconnect replays the last command.  When this page already carried
    // it out and the main pane was changed after it (a GM tap), that change
    // stands: the replay is the same command, not a new event.
    if (m.replay && this.last && this.last.sig === sig && this.last.movedSince) {
      this._result(m.id, { applied: false, reason: 'the camera was changed on this screen after this command' });
      return;
    }

    // Where the hold goes back to.  A replay goes back to the page's default
    // camera, except on a reconnect in the middle of this page's own hold.
    let revertTo;
    if (!m.replay) revertTo = this._main();
    else if (this.hold && this.hold.cameraId === cameraId) revertTo = this.hold.revertTo;
    else revertTo = null;
    this._cancelHold();

    const r = await this._call(() => this.a.show(cameraId, { id: m.id, replay: m.replay === true }));
    this._result(m.id, r);
    if (!r.applied) return;
    this.last = { sig, movedSince: false };

    const hold = Number(m.hold);
    if (hold > 0 && revertTo !== cameraId) {
      const h = { cameraId, revertTo };
      h.timer = setTimeout(() => this._enqueue(() => this._endHold(h)), hold * 1000);
      this.hold = h;
    }
  }

  async _switchLayout(m) {
    const r = await this._call(() => this.a.switchLayout(String(m.layout), { id: m.id, replay: m.replay === true }));
    this._result(m.id, r);
  }

  async _call(fn) {
    try {
      const r = await fn();
      return r && typeof r === 'object' ? r : { applied: false, reason: 'not switched' };
    } catch (err) {
      return { applied: false, reason: String(err && err.message ? err.message : err).slice(0, 200) };
    }
  }

  /** The hold ran out with nothing else in between: back to the camera before. */
  async _endHold(h) {
    if (this.hold !== h) return;
    this.hold = null;
    const to = h.revertTo != null ? h.revertTo : this.a.defaultCameraId();
    if (to == null || to === this._main()) return;
    await this._call(() => this.a.show(to, { revert: true }));
  }

  _cancelHold() {
    if (this.hold) clearTimeout(this.hold.timer);
    this.hold = null;
  }

  _result(id, r) {
    const msg = { action: 'control-result', id, applied: r.applied === true };
    if (r.pending) msg.pending = true;
    if (r.reason) msg.reason = String(r.reason);
    this._send(msg);
  }

  /* --- the page's side --------------------------------------------------------- */

  result(id, r) { if (id != null) this._result(id, r); }

  mainChanged(how = 'other') {
    const main = this._main();
    const moved = main !== this.known.main;
    this.known.main = main;
    if (how !== 'command' && (moved || how === 'tap')) {
      this._cancelHold();                  // "unless another command or a GM tap came first"
      if (this.last) this.last.movedSince = true;
    }
    this._state(how === 'tap');
  }

  layoutChanged() {
    const layout = this._layout();
    if (layout === this.known.layout) return;
    this.known.layout = layout;
    this.known.main = this._main();
    this._cancelHold();
    this.last = null;
    this._state(false);
  }

  /** control-state with what changed since the server was last told (layout only when it changed). */
  _state(manual) {
    if (this.sent == null) return;         // not registered: the next hello carries it
    const msg = { action: 'control-state', manual };
    if (this.known.layout !== this.sent.layout) msg.layout = this.known.layout;
    if (this.known.main !== this.sent.main || manual) msg.mainCameraId = this.known.main;
    if (!('layout' in msg) && !('mainCameraId' in msg)) return;
    if (this._send(msg)) this.sent = { ...this.known };
  }
}
