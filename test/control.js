/**
 * The control API without a browser:  node test/control.js
 * Needs no LookyLooky instance and no camera: it starts the API and the
 * media socket on a random localhost port with made-up layouts, and plays
 * the pages as plain WebSocket clients.  Checks every /api/control endpoint,
 * the auth rule, room-wide vs named targeting (unnamed pages included), the
 * switched / not switched lists with the "no answer" timeout, the 404s, and
 * the replay to a page that connects after a command (hold left, hold run out).
 */
const http = require('http');
const path = require('path');
const os = require('os');
const fs = require('fs');
process.env.LOOKY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'looky-control-'));
delete process.env.LOOKY_CONTROL_TOKEN;
delete process.env.LOOKY_ADMIN_PASSWORD;
const WebSocket = require('ws');
const { Router, sendError } = require('../server/http-util');
const api = require('../server/api');
const { StreamHub } = require('../server/ws-server');
const { Control, etTime } = require('../server/control');

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TIMEOUT = 400;

/* --- made-up cameras and layouts ------------------------------------------- */

const slots = (...ids) => Object.fromEntries(ids.map((id, i) => [String(i), { cameraId: id, streamType: 'webcodecs' }]));
const store = {
  layouts: [
    { id: 'temple', name: 'Temple', gridType: '7f', slots: slots('cam-a', 'cam-b', 'cam-c') },
    { id: 'lobby', name: 'Lobby', gridType: '2x2', slots: slots('cam-d', 'cam-a') },
    { id: 'empty', name: 'Empty Room', gridType: '6f', slots: slots('cam-a', 'cam-b') },
    { id: 'hold', name: 'Hold Room', gridType: '6f', slots: slots('cam-a', 'cam-b') },
  ],
};
const cams = ['cam-a', 'cam-b', 'cam-c', 'cam-d'].map((id) => ({ id, name: `Camera ${id.slice(-1).toUpperCase()}`, enabled: true }));
const manager = {
  camera: (id) => cams.find((c) => c.id === id) || null,
  list: () => cams.map((c) => ({
    id: c.id, name: c.name, status: 'running', lastError: null,
    problem: c.id === 'cam-c' ? { kind: 'network', text: 'The camera cannot be reached on the network', since: new Date().toISOString() } : null,
    variants: [{ label: 'sub', delivery: c.id === 'cam-a' ? 'unicast' : null }],
  })),
};

const logs = [];
const control = new Control({ store, manager, timeoutMs: TIMEOUT, log: (l) => logs.push(l) });
const hub = new StreamHub(manager, { allowedOrigins: ['*'], control });
const router = new Router();
api.register(router, { store, manager, hub, control });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  const m = router.match(req.method, url.pathname);
  if (!m) return sendError(res, 404, 'No such endpoint');
  try { await m.route.handler(req, res, m.params, url); } catch (err) { sendError(res, err.status || 500, err.message); }
});
hub.attach(server);

let base = '';
let auth = null;   // Authorization header for the next requests
async function call(method, p, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = auth;
  const t0 = Date.now();
  const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await r.json(); } catch { /* not JSON */ }
  return { status: r.status, json, ms: Date.now() - t0 };
}
const post = (p, b) => call('POST', p, b);
const get = (p) => call('GET', p);

/**
 * A fake page.  answer(msg) returns the control-result fields, or null for
 * a page that never answers.  On control-layout it moves and reports it.
 */
function page({ screen = null, kind = 'wall', layout, main = null, answer = () => ({ applied: true }) }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/cameras/stream');
    const p = { ws, got: [], layout, main };
    p.next = (ms = TIMEOUT * 2) => new Promise((res) => {
      const start = p.got.length;
      const t0 = Date.now();
      const tick = () => (p.got.length > start ? res(p.got[start]) : Date.now() - t0 > ms ? res(null) : setTimeout(tick, 10));
      tick();
    });
    p.close = () => new Promise((res) => { ws.once('close', res); ws.close(); });
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      p.got.push(msg);
      if (msg.type !== 'control-show' && msg.type !== 'control-layout') return;
      const a = answer(msg, p);
      if (!a) return;
      ws.send(JSON.stringify({ action: 'control-result', id: msg.id, ...a }));
      if (!a.applied) return;
      if (msg.type === 'control-show') { p.main = msg.cameraId; ws.send(JSON.stringify({ action: 'control-state', mainCameraId: msg.cameraId, manual: false })); }
      else { p.layout = msg.layout; ws.send(JSON.stringify({ action: 'control-state', layout: msg.layout, mainCameraId: null, manual: false })); }
    });
    ws.on('error', reject);
    ws.on('open', async () => {
      ws.send(JSON.stringify({ action: 'control-hello', screen, page: kind, layout, mainCameraId: main }));
      await sleep(60);   // registered (and any replay sent) before the test goes on
      resolve(p);
    });
  });
}
const shows = (p) => p.got.filter((m) => m.type === 'control-show' || m.type === 'control-layout');
const names = (list) => list.map((x) => `${x.screen}/${x.page}`).sort().join(',');

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  try {
    /* --- reads ----------------------------------------------------------- */
    let r = await get('/api/control/layouts');
    const temple = r.json && r.json.layouts.find((l) => l.id === 'temple');
    check('layouts: every layout with its cameras', r.status === 200 && r.json.layouts.length === 4 && temple.cameras.length === 3, JSON.stringify(r.json && r.json.layouts.map((l) => l.id)));
    check('layouts: per camera slot, id, name, main/preview, live, problem',
      temple.cameras[0].slot === 0 && temple.cameras[0].id === 'cam-a' && temple.cameras[0].name === 'Camera A'
      && temple.cameras[0].role === 'main' && temple.cameras[1].role === 'preview' && temple.cameras[0].live === true
      && temple.cameras[1].live === false && temple.cameras[2].problem && temple.cameras[2].problem.kind === 'network',
      JSON.stringify(temple.cameras));
    const lobby0 = r.json.layouts.find((l) => l.id === 'lobby');
    check('layouts: a plain grid has no main slot', lobby0.mainSlots.length === 0 && lobby0.cameras.every((c) => c.role === 'preview'));

    /* --- pages register ----------------------------------------------------- */
    const gm = await page({ screen: 'temple-gm', kind: 'wall', layout: 'TEMPLE', main: 'cam-a' });   // layout by id, any case
    const gm2 = await page({ screen: 'Temple-GM', kind: 'view', layout: 'Temple' });                 // same name, by layout name
    const anon = await page({ kind: 'view', layout: 'temple' });                                     // unnamed
    const tv = await page({ screen: 'temple-tv', kind: 'wall', layout: 'temple', answer: () => null });  // never answers
    const lob = await page({ kind: 'view', layout: 'lobby', answer: () => ({ applied: false, reason: 'plain grid has no main pane' }) });
    const lobWall = await page({ screen: 'lobby-wall', kind: 'wall', layout: 'lobby' });

    r = await get('/api/control/screens');
    const gmInfo = r.json && r.json.screens.find((s) => s.screen === 'temple-gm');
    check('screens: every registered page, named or not', r.status === 200 && r.json.screens.length === 6
      && r.json.screens.filter((s) => s.screen === null).length === 2, JSON.stringify(r.json && r.json.screens.map((s) => s.screen)));
    check('screens: name, page, layout, main camera, connected since, address',
      gmInfo && gmInfo.page === 'wall' && gmInfo.layout === 'temple' && gmInfo.mainCameraId === 'cam-a'
      && !isNaN(Date.parse(gmInfo.connectedSince)) && /127\.0\.0\.1/.test(gmInfo.addr || '') && gmInfo.lastCommand === null, JSON.stringify(gmInfo));
    r = await get('/api/control/layouts');
    check('layouts: the screens showing each layout right now', names(r.json.layouts.find((l) => l.id === 'temple').screens) === 'Temple-GM/view,null/view,temple-gm/wall,temple-tv/wall',
      names(r.json.layouts.find((l) => l.id === 'temple').screens));

    /* --- room-wide command ------------------------------------------------- */
    r = await post('/api/control/layouts/Temple/show', { cameraId: 'cam-b', source: 'c4', event: 'objective 7 unlocked' });
    check('room: every screen on the layout gets control-show, named or not',
      [gm, gm2, anon, tv].every((p) => { const m = shows(p).pop(); return m && m.type === 'control-show' && m.cameraId === 'cam-b' && m.source === 'c4' && m.event === 'objective 7 unlocked'; })
      && shows(lob).length === 0 && shows(lobWall).length === 0);
    check('room: answer lists switched and not switched with reasons, "no answer" after the timeout',
      r.status === 200 && names(r.json.switched) === 'Temple-GM/view,null/view,temple-gm/wall'
      && r.json.notSwitched.length === 1 && r.json.notSwitched[0].screen === 'temple-tv' && r.json.notSwitched[0].reason === 'no answer'
      && r.ms >= TIMEOUT - 20, `${r.ms} ms ${JSON.stringify(r.json)}`);
    const line = logs.find((l) => /cam-b on layout temple/.test(l) && /switched/.test(l));
    check('room: the log line has the labels, the target, the result and a 12-hour ET time',
      !!line && /c4 "objective 7 unlocked"/.test(line) && /\d{1,2}:\d{2}:\d{2} (AM|PM) ET/.test(line) && /temple-tv \(wall\) \(no answer\)/.test(line), line);
    check('etTime: 12-hour Eastern', etTime(Date.UTC(2026, 11, 6, 23, 55, 0)) === '6:55:00 PM ET', etTime(Date.UTC(2026, 11, 6, 23, 55, 0)));

    r = await post('/api/control/layouts/lobby/show', { cameraId: 'cam-a' });
    check('room: a page that refuses is listed with its own reason', r.status === 200 && names(r.json.switched) === 'lobby-wall/wall'
      && r.json.notSwitched.length === 1 && r.json.notSwitched[0].reason === 'plain grid has no main pane' && r.ms < TIMEOUT, `${r.ms} ms ${JSON.stringify(r.json)}`);

    r = await get('/api/control/screens');
    const gmLast = r.json.screens.find((s) => s.screen === 'temple-gm').lastCommand;
    const tvLast = r.json.screens.find((s) => s.screen === 'temple-tv').lastCommand;
    check('screens: the last command, with source/event and result',
      gmLast.kind === 'show' && gmLast.cameraId === 'cam-b' && gmLast.source === 'c4' && gmLast.event === 'objective 7 unlocked'
      && gmLast.result.applied === true && tvLast.result.reason === 'no answer'
      && r.json.screens.find((s) => s.screen === 'temple-gm').mainCameraId === 'cam-b', JSON.stringify(gmLast));

    /* --- named commands ---------------------------------------------------- */
    const before = { gm: shows(gm).length, gm2: shows(gm2).length, anon: shows(anon).length, tv: shows(tv).length };
    r = await post('/api/control/screens/TEMPLE-gm/show', { cameraId: 'cam-c', hold: 30 });
    check('named: every page with the name gets it (case-insensitive), no one else',
      shows(gm).length === before.gm + 1 && shows(gm2).length === before.gm2 + 1 && shows(anon).length === before.anon && shows(tv).length === before.tv
      && shows(gm).pop().hold === 30);
    check('named: answer lists both', r.status === 200 && names(r.json.switched) === 'Temple-GM/view,temple-gm/wall' && r.json.notSwitched.length === 0, JSON.stringify(r.json));

    r = await post('/api/control/screens/lobby-wall/layout', { layout: 'Temple', source: 'c4', event: 'room reset' });
    const lw = shows(lobWall).filter((m) => m.type === 'control-layout').pop();
    check('named layout: the page gets control-layout with the layout id', r.status === 200 && lw && lw.layout === 'temple' && lw.event === 'room reset'
      && names(r.json.switched) === 'lobby-wall/wall', JSON.stringify(r.json));
    await sleep(80);
    const after = shows(lobWall).pop();
    check('named layout: a page that moves to a layout gets that layout\'s last command replayed',
      after.type === 'control-show' && after.cameraId === 'cam-b' && after.replay === true, JSON.stringify(after));

    /* --- 404 / 400 ----------------------------------------------------------- */
    const e = async (p, b, code, re) => { const x = await post(p, b); return x.status === code && re.test(x.json && x.json.error); };
    check('404: unknown layout', await e('/api/control/layouts/nowhere/show', { cameraId: 'cam-a' }, 404, /no layout 'nowhere'/));
    check('404: unknown camera', await e('/api/control/layouts/temple/show', { cameraId: 'cam-zz' }, 404, /no camera 'cam-zz'/));
    check('404: camera not in the layout', await e('/api/control/layouts/temple/show', { cameraId: 'cam-d' }, 404, /not in layout 'Temple'/));
    check('404: camera not in the named screen\'s layout', await e('/api/control/screens/temple-gm/show', { cameraId: 'cam-d' }, 404, /not in layout 'Temple'/));
    check('404: screen name no page registered', await e('/api/control/screens/nobody/show', { cameraId: 'cam-a' }, 404, /screen 'nobody'/)
      && await e('/api/control/screens/nobody/layout', { layout: 'temple' }, 404, /screen 'nobody'/));
    check('404: layout command to an unknown layout', await e('/api/control/screens/temple-gm/layout', { layout: 'nowhere' }, 404, /no layout 'nowhere'/));
    check('400: missing cameraId / bad hold', await e('/api/control/layouts/temple/show', {}, 400, /cameraId/)
      && await e('/api/control/layouts/temple/show', { cameraId: 'cam-a', hold: -5 }, 400, /hold/));

    /* --- a room with no screens, and replay ----------------------------------- */
    r = await post('/api/control/layouts/empty/show', { cameraId: 'cam-b', source: 'c4' });
    check('empty room: 200, both lists empty', r.status === 200 && r.json.switched.length === 0 && r.json.notSwitched.length === 0 && r.ms < 200, JSON.stringify(r.json));
    const late = await page({ kind: 'view', layout: 'Empty Room' });
    const rp = shows(late)[0];
    check('replay: a page that connects later gets the last command', rp && rp.type === 'control-show' && rp.cameraId === 'cam-b' && rp.replay === true && rp.source === 'c4' && !rp.hold, JSON.stringify(rp));
    await sleep(50);
    r = await get('/api/control/screens');
    const lateInfo = r.json.screens.find((s) => s.layout === 'empty');
    check('replay: the page\'s answer is recorded', lateInfo.lastCommand.replayOf > 0 && lateInfo.lastCommand.result.applied === true && lateInfo.mainCameraId === 'cam-b', JSON.stringify(lateInfo.lastCommand));

    // The newer of "last for its layout" and "last for its name".
    const gmLate = await page({ screen: 'temple-gm', kind: 'wall', layout: 'temple' });
    const anonLate = await page({ kind: 'wall', layout: 'temple' });
    const g = shows(gmLate)[0], a = shows(anonLate)[0];
    check('replay: the newer of layout and name wins (named page gets the name\'s, still in hold)',
      g && g.cameraId === 'cam-c' && g.replay && g.hold > 0 && g.hold <= 30, JSON.stringify(g));
    check('replay: an unnamed page gets the layout\'s', a && a.cameraId === 'cam-b' && a.replay && !a.hold, JSON.stringify(a));
    await post('/api/control/layouts/temple/show', { cameraId: 'cam-a' });
    const gmLate2 = await page({ screen: 'temple-gm', kind: 'wall', layout: 'temple' });
    check('replay: a newer room command beats an older named one', shows(gmLate2)[0] && shows(gmLate2)[0].cameraId === 'cam-a', JSON.stringify(shows(gmLate2)[0]));

    // Hold: replayed with the time left, not at all once it ran out.
    await post('/api/control/layouts/hold/show', { cameraId: 'cam-b', hold: 1 });
    await sleep(300);
    const inHold = await page({ kind: 'view', layout: 'hold' });
    const h = shows(inHold)[0];
    check('replay: inside its hold, with the time left', h && h.cameraId === 'cam-b' && h.hold === 1 && h.replay, JSON.stringify(h));
    await sleep(900);
    const afterHold = await page({ kind: 'view', layout: 'hold' });
    await sleep(150);
    check('replay: a command whose hold ran out is not replayed', shows(afterHold).length === 0, JSON.stringify(afterHold.got));

    /* --- a page that closes while the command waits -------------------------- */
    const quitter = await page({ screen: 'quitter', kind: 'wall', layout: 'lobby', answer: (m, p) => { if (m.replay) return { applied: true }; p.ws.close(); return null; } });
    r = await post('/api/control/screens/quitter/show', { cameraId: 'cam-d' });
    check('a page closing before it answers is listed, without waiting out the timeout',
      r.json.notSwitched.length === 1 && /closed/.test(r.json.notSwitched[0].reason) && r.ms < TIMEOUT, `${r.ms} ms ${JSON.stringify(r.json)}`);
    r = await post('/api/control/screens/quitter/show', { cameraId: 'cam-d' });
    check('a known name with no page open: 200, empty lists, remembered', r.status === 200 && r.json.switched.length === 0 && r.json.notSwitched.length === 0);
    void quitter;

    /* --- per name: the layout switch and the camera after it ------------------- */
    const roam = await page({ screen: 'roam', kind: 'wall', layout: 'lobby' });
    await post('/api/control/screens/roam/layout', { layout: 'temple', source: 'c4', event: 'to temple' });
    r = await post('/api/control/screens/roam/show', { cameraId: 'cam-c', source: 'c4', event: 'show c' });
    check('name: a show after a layout switch reaches the moved page', r.status === 200 && names(r.json.switched) === 'roam/wall', JSON.stringify(r.json));
    await roam.close();
    const roam2 = await page({ screen: 'roam', kind: 'wall', layout: 'lobby' });   // reloaded: its URL still says lobby
    await sleep(150);
    const rr = shows(roam2);
    check('name: a reloaded page gets the layout switch, then the camera, and nothing more',
      rr.length === 2 && rr[0].type === 'control-layout' && rr[0].layout === 'temple' && rr[0].replay
      && rr[1].type === 'control-show' && rr[1].cameraId === 'cam-c' && rr[1].replay, JSON.stringify(rr));
    r = await get('/api/control/screens');
    const roamInfo = r.json.screens.find((x) => x.screen === 'roam');
    check('name: the reloaded page ends on the right layout and camera', roamInfo.layout === 'temple' && roamInfo.mainCameraId === 'cam-c', JSON.stringify(roamInfo));

    // A page moving layouts by itself gets the newer of "the layout's" and "its name's".
    const mover = await page({ screen: 'mover', kind: 'view', layout: 'lobby' });
    await post('/api/control/layouts/temple/show', { cameraId: 'cam-b' });
    await sleep(20);
    await post('/api/control/screens/mover/show', { cameraId: 'cam-a' });
    const moveTo = async (layout) => { mover.ws.send(JSON.stringify({ action: 'control-state', layout, mainCameraId: null, manual: true })); await sleep(120); return shows(mover).pop(); };
    let mv = await moveTo('temple');
    check('state: a layout change replays the show for the name when it is newer', mv.cameraId === 'cam-a' && mv.replay, JSON.stringify(mv));
    await moveTo('lobby');
    await post('/api/control/layouts/temple/show', { cameraId: 'cam-c' });
    mv = await moveTo('temple');
    check('state: ... and the show for the layout when that is newer', mv.cameraId === 'cam-c' && mv.replay, JSON.stringify(mv));

    /* --- hello twice, a late answer, junk, log forging, caps ----------------- */
    const count0 = (await get('/api/control/screens')).json.screens.length;
    mover.ws.send(JSON.stringify({ action: 'control-hello', screen: 'mover-2', page: 'wall', layout: 'lobby', mainCameraId: null }));
    await sleep(80);
    r = await get('/api/control/screens');
    check('hello twice on one socket re-registers, no second screen', r.json.screens.length === count0
      && r.json.screens.some((x) => x.screen === 'mover-2' && x.page === 'wall' && x.layout === 'lobby') && !r.json.screens.some((x) => x.screen === 'mover'));

    r = await post('/api/control/screens/temple-tv/show', { cameraId: 'cam-a' });
    const lateId = r.json.id;
    tv.ws.send(JSON.stringify({ action: 'control-result', id: lateId, applied: true }));
    await sleep(60);
    r = await get('/api/control/screens');
    const tvAfter = r.json.screens.find((x) => x.screen === 'temple-tv').lastCommand;
    check('a late control-result after the timeout updates the last command', tvAfter.id === lateId && tvAfter.result && tvAfter.result.applied === true, JSON.stringify(tvAfter));

    for (const junk of ['null', '42', '"text"', '[]', 'not json']) mover.ws.send(junk);
    mover.ws.send(JSON.stringify({ action: 'control-state', mainCameraId: 'cam-d', manual: true }));
    await sleep(60);
    r = await get('/api/control/screens');
    check('junk messages (null, a number, a string) are ignored, the socket keeps working',
      r.json.screens.some((x) => x.screen === 'mover-2' && x.mainCameraId === 'cam-d'));

    const nLogs = logs.length;
    await post('/api/control/layouts/lobby/show', { cameraId: 'cam-a', source: 'c4\r\n[control] forged', event: 'line\nbreak\u2028x' });
    const newLogs = logs.slice(nLogs);
    check('no line breaks or control characters reach the log', newLogs.length > 0 && newLogs.every((l) => !/[\u0000-\u001f\u2028]/.test(l)), JSON.stringify(newLogs));

    control.maxNames = control.knownNames.size;
    const capped = await page({ screen: 'one-too-many', kind: 'view', layout: 'lobby' });
    const capMsg = capped.got[0];
    control.maxNames = 500;
    control.maxScreens = control.screens.size;
    const capped2 = await page({ kind: 'view', layout: 'lobby' });
    const capMsg2 = capped2.got[0];
    control.maxScreens = 500;
    r = await get('/api/control/screens');
    check('caps: past the name / screen limit, control-hello is refused with a message',
      capMsg && capMsg.type === 'error' && /screen names/.test(capMsg.message) && capMsg2 && capMsg2.type === 'error' && /screens registered/.test(capMsg2.message)
      && !r.json.screens.some((x) => x.screen === 'one-too-many'), JSON.stringify([capMsg, capMsg2]));
    for (const p of [roam2, mover, capped, capped2]) p.ws.close();

    /* --- the socket ---------------------------------------------------------- */
    gm.ws.send(JSON.stringify({ action: 'subscribe', cameraId: 'cam-a' }));
    const refused = await gm.next();
    check('a control socket refuses video', refused && refused.type === 'error' && /control socket/.test(refused.message), JSON.stringify(refused));
    gm.ws.send(JSON.stringify({ action: 'control-state', mainCameraId: 'cam-c', manual: true }));
    await sleep(50);
    r = await get('/api/control/screens');
    const tapped = r.json.screens.find((s) => s.screen === 'temple-gm' && s.manual === true);
    check('control-state: a GM tap is recorded as manual', !!tapped && tapped.mainCameraId === 'cam-c');
    await gm2.close();
    await sleep(50);
    r = await get('/api/control/screens');
    check('a closed page leaves the list', !r.json.screens.some((s) => s.screen === 'Temple-GM'));

    /* --- auth -------------------------------------------------------------- */
    const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
    const status = async (method, p, body) => (await call(method, p, body)).status;
    process.env.LOOKY_CONTROL_TOKEN = 'test-token-1';
    auth = null;
    const noCred = await status('GET', '/api/control/layouts');
    auth = 'Bearer wrong';
    const wrong = await status('GET', '/api/control/screens');
    const wrongPost = await status('POST', '/api/control/layouts/temple/show', { cameraId: 'cam-a' });
    auth = 'Bearer test-token-1';
    const right = await status('GET', '/api/control/screens');
    const rightPost = await status('POST', '/api/control/layouts/empty/show', { cameraId: 'cam-a' });
    check('auth: token set: none or wrong is 401, the right Bearer is accepted', noCred === 401 && wrong === 401 && wrongPost === 401 && right === 200 && rightPost === 200,
      [noCred, wrong, wrongPost, right, rightPost].join(' '));
    process.env.LOOKY_ADMIN_PASSWORD = 'test-pass-1';
    auth = basic('admin', 'test-pass-1');
    const adm = await status('GET', '/api/control/layouts');
    auth = basic('admin', 'nope');
    const admWrong = await status('GET', '/api/control/layouts');
    auth = 'Bearer test-token-1';
    const tokStill = await status('GET', '/api/control/layouts');
    check('auth: both set: the admin password and the token are accepted, a wrong password is not', adm === 200 && admWrong === 401 && tokStill === 200, [adm, admWrong, tokStill].join(' '));
    delete process.env.LOOKY_CONTROL_TOKEN;
    auth = 'Bearer test-token-1';
    const tokGone = await status('GET', '/api/control/layouts');
    auth = basic('admin', 'test-pass-1');
    const admOnly = await status('GET', '/api/control/layouts');
    check('auth: only the admin password set: Basic works, a Bearer does not', tokGone === 401 && admOnly === 200, [tokGone, admOnly].join(' '));
    delete process.env.LOOKY_ADMIN_PASSWORD;
    auth = null;
    check('auth: neither set: open', await status('GET', '/api/control/screens') === 200);

    for (const p of [gm, anon, tv, lob, lobWall, late, gmLate, anonLate, gmLate2, inHold, afterHold]) p.ws.close();
  } catch (err) {
    check('no exceptions', false, err.stack);
  } finally {
    server.close();
    hub.closeAll();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
