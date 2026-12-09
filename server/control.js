'use strict';
/**
 * Control: lets another system (C4, the game controller) switch what a room's
 * screens show, over HTTP (/api/control/..., api.js) and the control messages
 * on the media socket (ws-server.js, whose header documents them).
 *
 *   room   = a layout, addressed by id or name (case-insensitive, like
 *            wall.html?layout= and camera-view.html?layout=)
 *   screen = one open wall or view page that sent `control-hello`; it may
 *            carry a name (&screen=temple-gm).  Names compare case-insensitively.
 *
 * A command goes to every screen on the room's layout (named or not), or to
 * every screen with a name.  The answer lists who switched and who didn't,
 * after every target answered or `timeoutMs` ran out ("no answer").
 *
 * Kept in memory (never on disk): the last camera command per layout, and
 * per screen name the last layout switch and the last camera command after
 * it.  A page that registers gets its name's layout switch replayed first
 * (when it is on another layout), then the newer still-valid camera command
 * of "its layout" and "its name", with the time left on its hold; a command
 * whose hold has run out is not replayed.  A page that moves to another
 * layout gets the same camera rule for the new layout.  Nothing survives a
 * restart: C4 re-sends on its next event.
 *
 * Registering is unauthenticated, like the media socket, so the registry is
 * capped (MAX_SCREENS open pages, MAX_NAMES names) and every caller-supplied
 * string is cut short and stripped of control characters before it is logged.
 */

const TIMEOUT_MS = 2000;
const MAX_HOLD_S = 24 * 3600;
const MAX_SCREENS = 500;
const MAX_NAMES = 500;

/**
 * The large panel(s) of each featured grid type, as in CameraGrid's
 * defaultLayoutDefs() (public/js/camera/viewer.js).  Plain grids have none.
 */
const MAIN_SLOTS = { '6f': [0], '7f': [0], '8f': [0], '10f': [0], '13f': [4], '17f': [5], '10d': [0, 1], '14d': [0, 1] };

/** "6:55:12 PM ET": log lines are read by people, in the business's time zone. */
function etTime(ms = Date.now()) {
  try {
    return new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true }) + ' ET';
  } catch { return new Date(ms).toISOString(); }
}

/** Control characters (CR/LF included) become spaces, so a caller can't forge log lines. */
const clean = (v) => String(v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
const text = (v, n) => { const t = typeof v === 'string' ? clean(v).trim() : ''; return t ? t.slice(0, n) : null; };
const nameKey = (name) => (name == null ? null : String(name).toLowerCase());
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

class ControlError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

class Control {
  /**
   * @param {object} o
   * @param {{layouts: object[]}} o.store
   * @param {{camera(id): object|null, list(): object[]}} o.manager
   */
  constructor({ store, manager, timeoutMs = TIMEOUT_MS, log = (line) => console.log(line), maxScreens = MAX_SCREENS, maxNames = MAX_NAMES }) {
    this.store = store;
    this.maxScreens = maxScreens;
    this.maxNames = maxNames;
    this.manager = manager;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.screens = new Set();
    this.knownNames = new Map();      // name key -> name as first registered
    this.byLayout = new Map();        // layout id -> last command
    this.byNameLayout = new Map();    // name key -> last layout switch
    this.byNameShow = new Map();      // name key -> last camera command (cleared by a layout switch)
    this.waiting = new Map();         // command id -> { screens: Map<screen, entry>, done }
    this.nextCmd = 1;
    this.nextScreen = 1;
  }

  /* --- lookups ------------------------------------------------------------ */

  findLayout(want) {
    if (want == null || want === '') return null;
    const key = String(want).trim().toLowerCase();
    const ls = this.store.layouts || [];
    return ls.find((l) => String(l.id).toLowerCase() === key) || ls.find((l) => String(l.name).toLowerCase() === key) || null;
  }

  static layoutCameraIds(layout) {
    return Object.keys(layout.slots || {}).map(Number).sort((a, b) => a - b)
      .map((k) => layout.slots[String(k)] && layout.slots[String(k)].cameraId).filter(Boolean);
  }

  screensNamed(name) {
    const key = nameKey(name);
    return [...this.screens].filter((s) => s.key === key);
  }

  /* --- the page side (ws-server.js) -------------------------------------- */

  /** `control-hello`: register (or re-register) the socket's page, then replay. */
  hello(conn, msg, screen = null) {
    const name = text(msg.screen, 64);
    const key = nameKey(name);
    if (!screen && this.screens.size >= this.maxScreens) throw new ControlError(503, `Too many screens registered (${this.maxScreens})`);
    if (key && !this.knownNames.has(key) && this.knownNames.size >= this.maxNames) throw new ControlError(503, `Too many screen names (${this.maxNames})`);
    const s = screen || { id: this.nextScreen++, conn, connectedAt: Date.now(), lastCommand: null };
    s.name = name;
    s.key = key;
    s.page = msg.page === 'wall' ? 'wall' : 'view';
    this.setLayout(s, msg.layout);
    s.mainCameraId = text(msg.mainCameraId, 128);
    s.manual = false;
    s.expectLayout = null;
    this.screens.add(s);
    if (key && !this.knownNames.has(key)) this.knownNames.set(key, name);

    // The name's layout switch first, then the camera for the layout the page ends up on.
    let layoutId = s.layoutId;
    const sw = key && this.byNameLayout.get(key);
    if (sw && sw.layout !== s.layoutId && this.store.layouts.some((l) => l.id === sw.layout)) {
      this.replay(s, [sw]);
      layoutId = s.expectLayout = sw.layout;
    }
    this.replayShow(s, layoutId);
    return s;
  }

  /** `control-state`: the page's layout or main camera changed. */
  state(s, msg) {
    const before = s.layoutId;
    let expected = false;
    if (msg.layout !== undefined) {
      this.setLayout(s, msg.layout);
      // The move hello's replay asked for: its camera was already sent with it.
      expected = !!s.expectLayout && s.layoutId === s.expectLayout;
      s.expectLayout = null;
    }
    if (msg.mainCameraId !== undefined) s.mainCameraId = text(msg.mainCameraId, 128);
    s.manual = msg.manual === true;
    if (s.layoutId && s.layoutId !== before && !expected) this.replayShow(s, s.layoutId);
  }

  /** The newer still-valid camera command of "this layout" and "this screen's name". */
  replayShow(s, layoutId) {
    this.replay(s, [layoutId && this.byLayout.get(layoutId), s.key && this.byNameShow.get(s.key)]);
  }

  /** `control-result`: a page's answer to a command. */
  result(s, msg) {
    const r = { applied: msg.applied === true, pending: msg.pending === true || undefined, reason: text(msg.reason, 200) || undefined };
    if (s.lastCommand && s.lastCommand.id === msg.id) s.lastCommand.result = r;
    const w = this.waiting.get(msg.id);
    if (w && w.screens.has(s) && !w.screens.get(s)) {
      w.screens.set(s, r);
      w.check();
    }
  }

  /** The socket closed. */
  drop(s) {
    if (!this.screens.delete(s)) return;
    for (const w of this.waiting.values()) {
      if (w.screens.has(s) && !w.screens.get(s)) { w.screens.set(s, { applied: false, reason: 'page closed before answering' }); w.check(); }
    }
  }

  setLayout(s, want) {
    const l = this.findLayout(want);
    s.layoutId = l ? l.id : null;
    s.layoutAsked = l ? null : text(want, 128);
  }

  /** Send the newest still-valid command of `candidates` to one screen. */
  replay(s, candidates) {
    const now = Date.now();
    const live = candidates.filter((c) => c && !(c.hold && c.at + c.hold * 1000 <= now)).sort((a, b) => b.at - a.at);
    const c = live[0];
    if (!c) return;
    const hold = c.hold ? Math.max(1, Math.ceil((c.at + c.hold * 1000 - now) / 1000)) : undefined;
    const id = this.nextCmd++;
    s.lastCommand = { ...c, id, replayOf: c.id, hold, result: null };
    s.conn.json(this.message(c, id, { hold, replay: true }));
    this.log(`[control] ${etTime(now)} replay to ${this.label(s.name, s.page)}: ${this.describe(c)} (from ${etTime(c.at)})`);
  }

  /* --- commands (api.js) --------------------------------------------------- */

  /**
   * Show a camera in the main pane.  `to` is { layout } (every screen on that
   * room) or { screen } (every screen with that name).  Resolves to
   * { id, switched: [...], notSwitched: [...] }; throws ControlError (400/404).
   */
  async show(to, body) {
    const cameraId = text(body && body.cameraId, 128);
    if (!cameraId) throw new ControlError(400, 'cameraId is required, for example { "cameraId": "cam-02" }');
    let hold;
    if (body.hold != null) {
      hold = Number(body.hold);
      if (!Number.isFinite(hold) || hold <= 0 || hold > MAX_HOLD_S) throw new ControlError(400, `hold is a number of seconds, more than 0 and at most ${MAX_HOLD_S}`);
    }
    if (!this.manager.camera(cameraId)) throw new ControlError(404, `There is no camera '${cameraId}'.`);
    const base = { kind: 'show', cameraId, hold, source: text(body.source, 100), event: text(body.event, 200) };

    if (to.layout != null) {
      const layout = this.requireLayout(to.layout);
      if (!Control.layoutCameraIds(layout).includes(cameraId)) throw new ControlError(404, `Camera '${cameraId}' is not in layout '${layout.name}'.`);
      const cmd = this.remember({ ...base, target: { layout: layout.id } });
      return this.send(cmd, [...this.screens].filter((s) => s.layoutId === layout.id));
    }

    const name = this.requireName(to.screen);
    const all = this.screensNamed(name);
    const fits = (s) => { const l = s.layoutId && this.store.layouts.find((x) => x.id === s.layoutId); return !!l && Control.layoutCameraIds(l).includes(cameraId); };
    const targets = all.filter(fits);
    if (all.length && !targets.length) {
      const l = all[0].layoutId && this.store.layouts.find((x) => x.id === all[0].layoutId);
      throw new ControlError(404, `Camera '${cameraId}' is not in layout '${l ? l.name : all[0].layoutAsked || 'none'}', which screen '${name}' shows.`);
    }
    const cmd = this.remember({ ...base, target: { screen: name } });
    const skipped = all.filter((s) => !fits(s)).map((s) => ({ s, reason: `camera '${cameraId}' is not in this screen's layout` }));
    return this.send(cmd, targets, skipped);
  }

  /** Switch the screens with a name to another layout. */
  async switchLayout(name, body) {
    const want = text(body && body.layout, 128);
    if (!want) throw new ControlError(400, 'layout is required, for example { "layout": "Temple" }');
    const layout = this.requireLayout(want);
    name = this.requireName(name);
    const cmd = this.remember({ kind: 'layout', layout: layout.id, source: text(body.source, 100), event: text(body.event, 200), target: { screen: name } });
    return this.send(cmd, this.screensNamed(name));
  }

  requireLayout(want) {
    const l = this.findLayout(want);
    if (!l) throw new ControlError(404, `There is no layout '${want}'. GET /api/control/layouts lists them.`);
    return l;
  }

  requireName(name) {
    const key = nameKey(text(name, 64));
    if (!key || !this.knownNames.has(key)) throw new ControlError(404, `No page has registered as screen '${name}' since LookyLooky started.`);
    return this.knownNames.get(key);
  }

  remember(c) {
    const cmd = { ...c, id: this.nextCmd++, at: Date.now() };
    const key = nameKey(c.target.screen);
    if (c.target.layout) this.byLayout.set(c.target.layout, cmd);
    else if (c.kind === 'layout') { this.byNameLayout.set(key, cmd); this.byNameShow.delete(key); }
    else this.byNameShow.set(key, cmd);
    return cmd;
  }

  /** `extra.hold` (replays) replaces the command's hold with the time left. */
  message(c, id, extra = {}) {
    const m = c.kind === 'show' ? { type: 'control-show', id, cameraId: c.cameraId } : { type: 'control-layout', id, layout: c.layout };
    const hold = 'hold' in extra ? extra.hold : c.hold;
    if (hold) m.hold = hold;
    if (c.source) m.source = c.source;
    if (c.event) m.event = c.event;
    if (extra.replay) m.replay = true;
    return m;
  }

  /** Send to `targets`, wait for their answers (or the timeout), log, answer. */
  send(cmd, targets, skipped = []) {
    return new Promise((resolve) => {
      const w = { screens: new Map(targets.map((s) => [s, null])) };
      let timer = null;
      const finish = () => {
        clearTimeout(timer);
        this.waiting.delete(cmd.id);
        const out = { id: cmd.id, switched: [], notSwitched: [] };
        for (const [s, r0] of w.screens) {
          const r = r0 || { applied: false, reason: 'no answer' };
          if (!r0 && s.lastCommand && s.lastCommand.id === cmd.id) s.lastCommand.result = r;
          if (r.applied) out.switched.push({ screen: s.name, page: s.page, ...(r.pending ? { pending: true } : {}) });
          else out.notSwitched.push({ screen: s.name, page: s.page, reason: r.reason || 'not switched' });
        }
        for (const { s, reason } of skipped) out.notSwitched.push({ screen: s.name, page: s.page, reason });
        this.log(`[control] ${etTime(cmd.at)} ${this.describe(cmd)}: `
          + (targets.length + skipped.length === 0 ? 'no screens open (remembered for the next page)'
            : `switched ${out.switched.map((x) => this.label(x.screen, x.page)).join(', ') || 'none'}`
              + (out.notSwitched.length ? `; not switched ${out.notSwitched.map((x) => `${this.label(x.screen, x.page)} (${x.reason})`).join(', ')}` : '')));
        resolve(out);
      };
      w.check = () => { if ([...w.screens.values()].every(Boolean)) finish(); };
      this.waiting.set(cmd.id, w);
      for (const s of targets) {
        s.lastCommand = { ...cmd, result: null };
        s.conn.json(this.message(cmd, cmd.id));
      }
      if (!targets.length) return finish();
      timer = setTimeout(finish, this.timeoutMs);
    });
  }

  describe(c) {
    const what = c.kind === 'show' ? `show ${c.cameraId}${c.hold ? ` for ${c.hold} s` : ''}` : `switch to layout ${c.layout}`;
    const where = c.target.layout ? `on layout ${c.target.layout}` : `on screen ${c.target.screen}`;
    const why = [c.source, c.event && `"${c.event}"`].filter(Boolean).join(' ');
    return clean(`${why ? why + ': ' : ''}${what} ${where}`);
  }

  label(name, page) { return clean(`${name || '(unnamed)'} (${page})`); }

  /* --- reads (api.js) ----------------------------------------------------- */

  static commandInfo(c) {
    if (!c) return null;
    const o = { id: c.id, kind: c.kind, at: iso(c.at) };
    if (c.kind === 'show') o.cameraId = c.cameraId; else o.layout = c.layout;
    if (c.hold) o.hold = c.hold;
    o.source = c.source || null;
    o.event = c.event || null;
    o.target = c.target;
    if (c.replayOf) o.replayOf = c.replayOf;
    if ('result' in c) o.result = c.result;  // null while waiting for the page
    return o;
  }

  layoutsInfo() {
    const status = new Map(this.manager.list().map((c) => [c.id, c]));
    return (this.store.layouts || []).map((l) => {
      const main = MAIN_SLOTS[l.gridType] || [];
      const cameras = Object.keys(l.slots || {}).map(Number).sort((a, b) => a - b).map((slot) => {
        const id = l.slots[String(slot)].cameraId;
        const st = status.get(id);
        return {
          slot, id, name: st ? st.name : null,
          role: main.includes(slot) ? 'main' : 'preview',
          exists: !!st,
          enabled: st ? st.status === 'running' : false,
          live: st ? st.variants.some((v) => v.delivery) : false,
          problem: st ? st.problem : null,
        };
      });
      return {
        id: l.id, name: l.name, gridType: l.gridType, mainSlots: main, cameras,
        screens: [...this.screens].filter((s) => s.layoutId === l.id).map((s) => ({ screen: s.name, page: s.page, mainCameraId: s.mainCameraId })),
        lastCommand: Control.commandInfo(this.byLayout.get(l.id)),
      };
    });
  }

  screensInfo() {
    return [...this.screens].map((s) => ({
      screen: s.name, page: s.page,
      layout: s.layoutId || s.layoutAsked, knownLayout: !!s.layoutId,
      mainCameraId: s.mainCameraId, manual: s.manual,
      connectedSince: iso(s.connectedAt), addr: s.conn.forwardedFor || s.conn.addr || null,
      lastCommand: Control.commandInfo(s.lastCommand),
    }));
  }
}

module.exports = { Control, ControlError, etTime, MAIN_SLOTS, MAX_SCREENS, MAX_NAMES };
