/**
 * The wall and the view board following control commands (issue 26), in a real
 * browser against a dev instance:
 *   node test/control-pages.js https://localhost:18443 [http://localhost:18080]
 * Creates five test-pattern cameras and three layouts through the API (a 6f
 * room with a fifth camera past the view board's six panes, a second 6f, a
 * 2x2), opens wall.html / camera-view.html pages and drives them through
 * /api/control/... .  Needs the control API open (no LOOKY_CONTROL_TOKEN or
 * admin password, as on docker-compose.dev.yml).  Never point it at the real
 * instance.
 */
const { chromium } = require('playwright');
const BASE = process.argv[2] || 'https://localhost:18443';
const API = process.argv[3] || BASE.replace('https:', 'http:').replace(/:\d+$/, ':18080');
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CAMS = ['cpa0', 'cpa1', 'cpa2', 'cpa3', 'cpa4'];
// The server remembers commands per layout and screen name until it restarts: fresh ones every run.
const RUN = Date.now().toString(36).slice(-6);
const LA = `ctla-${RUN}`, LB = `ctlb-${RUN}`, LG = `ctlg-${RUN}`, GM = `test-gm-${RUN}`, TV = `test-tv-${RUN}`, SG = `story-gm-${RUN}`;

async function api(method, path, body) {
  const r = await fetch(API + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return r.json().catch(() => ({}));
}
const screens = async () => (await api('GET', '/api/control/screens')).screens || [];
const show = (to, body) => api('POST', `/api/control/${to}/show`, body);

/** Poll `fn` until it returns something truthy, up to `ms`; the last value either way. */
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(250); }
  return v;
}

// Both read nulls while a reloaded page is still loading.
const wallMain = (p) => p.evaluate(() => ({ sel: window.__claudiferWall?.selectedID ?? null, dom: document.querySelector('#wall .grid')?.children[0]?.id || null }));
const viewMain = (p) => p.evaluate(() => ({ main: window.__claudiferGrid?.mainCameraId() ?? null, dom: document.getElementById('viewGrid')?.children[0]?.id || null }));
const wallIs = async (p, id) => { const m = await wallMain(p); return m.sel === id && m.dom === `card-${id}`; };
const viewIs = async (p, id) => { const m = await viewMain(p); return m.main === id && m.dom === `card-${id}`; };
const brief = (r) => JSON.stringify({ switched: r.switched, notSwitched: r.notSwitched, error: r.error });

(async () => {
  for (const id of CAMS) {
    await api('POST', '/api/cameras', { id, name: `Control ${id}`, group: 'Control test', force: true, sources: [{ label: 'main', url: 'test:320x180@10' }] });
  }
  // cpa4 sits in slot 8: on the wall (a fifth preview), past the six panes of a 6f view board.
  await api('POST', '/api/layouts', { id: LA, name: LA, gridType: '6f',
    slots: { 0: { cameraId: 'cpa0' }, 1: { cameraId: 'cpa1' }, 2: { cameraId: 'cpa2' }, 3: { cameraId: 'cpa3' }, 8: { cameraId: 'cpa4' } } });
  await api('POST', '/api/layouts', { id: LB, name: LB, gridType: '6f', slots: { 0: { cameraId: 'cpa1' }, 1: { cameraId: 'cpa0' } } });
  await api('POST', '/api/layouts', { id: LG, name: LG, gridType: '2x2',
    slots: { 0: { cameraId: 'cpa0' }, 1: { cameraId: 'cpa1' }, 2: { cameraId: 'cpa2' }, 3: { cameraId: 'cpa3' } } });

  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const pages = [];
  const open = async (url) => {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    const p = await ctx.newPage();
    const errors = []; p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(BASE + url); await p.waitForTimeout(4000);
    const o = { p, ctx, errors, url };
    pages.push(o);
    return o;
  };

  try {
    // ── Registration ──
    const W = await open(`/wall.html?layout=${LA}&screen=${GM}&audio=none&camera=cpa2`);
    const V = await open(`/camera-view.html?layout=${LA}`);
    const reg = await until(async () => {
      const s = (await screens()).filter((x) => x.layout === LA);
      const w = s.find((x) => x.page === 'wall'), v = s.find((x) => x.page === 'view');
      return w && v && w.mainCameraId === 'cpa2' && v.mainCameraId === 'cpa0' ? s : null;
    });
    const regW = reg && reg.find((x) => x.page === 'wall'), regV = reg && reg.find((x) => x.page === 'view');
    check('register: a named wall and an unnamed view board register with their layout and main camera',
      !!regW && regW.screen === GM && !!regV && regV.screen === null, JSON.stringify(reg));
    check('wall: ?camera= puts that camera in the main pane from the start', await wallIs(W.p, 'cpa2'), JSON.stringify(await wallMain(W.p)));

    // ── A room-wide show moves both ──
    let r = await show(`layouts/${LA}`, { cameraId: 'cpa3', source: 'test', event: 'room-wide' });
    let okW = await until(() => wallIs(W.p, 'cpa3'), 3000), okV = await until(() => viewIs(V.p, 'cpa3'), 3000);
    check('show (room): the named wall and the unnamed view board both put the camera in the main pane',
      r.switched?.length === 2 && r.notSwitched?.length === 0 && okW && okV, brief(r) + ' ' + JSON.stringify([await wallMain(W.p), await viewMain(V.p)]));

    // ── A named show moves only the named page ──
    r = await show(`screens/${GM}`, { cameraId: 'cpa1' });
    okW = await until(() => wallIs(W.p, 'cpa1'), 3000);
    await sleep(500);
    okV = await viewIs(V.p, 'cpa3');
    check('show (named): only the named wall moves, the view board stays',
      r.switched?.length === 1 && r.switched[0].screen === GM && okW && okV, brief(r) + ' ' + JSON.stringify([await wallMain(W.p), await viewMain(V.p)]));

    // ── A camera outside the board: reported, not forced ──
    r = await show(`layouts/${LA}`, { cameraId: 'cpa4' });
    okW = await until(() => wallIs(W.p, 'cpa4'), 3000);
    okV = await viewIs(V.p, 'cpa3');
    const outV = (r.notSwitched || []).find((x) => x.page === 'view');
    check('show: a camera not among the view board\'s panes is reported ("camera not in this layout") and nothing moves; the wall, which has it, switches',
      r.switched?.length === 1 && r.switched[0].page === 'wall' && outV && outV.reason === 'camera not in this layout' && okW && okV, brief(r));
    const wallOut = await W.p.evaluate(() => { const before = window.__claudiferWall.selectedID; const res = window.__claudiferWall.ControlShow('no-such-camera', { id: 0 }); return { res, same: window.__claudiferWall.selectedID === before }; });
    check('show: the wall reports a camera it has no preview of ("camera not on this wall") and keeps its main pane',
      wallOut.res.applied === false && wallOut.res.reason === 'camera not on this wall' && wallOut.same, JSON.stringify(wallOut));

    // ── A plain grid has no main pane ──
    {
      const G = await open(`/camera-view.html?layout=${LG}`);
      await until(async () => (await screens()).some((x) => x.layout === LG));
      const order = () => G.p.evaluate(() => [...document.getElementById('viewGrid').children].map((c) => c.id).join(','));
      const before = await order();
      r = await show(`layouts/${LG}`, { cameraId: 'cpa3' });
      await sleep(500);
      const after = await order();
      check('show: a plain grid answers "plain grid has no main pane" and nothing moves',
        r.switched?.length === 0 && r.notSwitched?.length === 1 && r.notSwitched[0].reason === 'plain grid has no main pane' && before === after, brief(r) + ` ${before} -> ${after}`);
      await G.ctx.close();
    }

    // ── A GM tap is reported as manual, and the next command wins over it ──
    await W.p.click('#wall #card-cpa3');
    const tapped = await until(async () => { const s = (await screens()).find((x) => x.screen === GM); return s && s.mainCameraId === 'cpa3' && s.manual ? s : null; }, 3000);
    check('tap: a GM tap still changes the wall\'s main pane and is reported with manual: true', !!tapped && await wallIs(W.p, 'cpa3'), JSON.stringify(tapped));
    r = await show(`screens/${GM}`, { cameraId: 'cpa0' });
    okW = await until(() => wallIs(W.p, 'cpa0'), 3000);
    const after = await until(async () => { const s = (await screens()).find((x) => x.screen === GM); return s && s.mainCameraId === 'cpa0' && !s.manual ? s : null; }, 3000);
    check('tap: the next command wins over the tap (no lockout)', okW && !!after, brief(r));
    // A command to the camera the GM tapped up: nothing moves, but it is the command's now (manual cleared).
    await W.p.click('#wall #card-cpa1');
    await until(async () => { const s = (await screens()).find((x) => x.screen === GM); return s && s.mainCameraId === 'cpa1' && s.manual; }, 3000);
    r = await show(`screens/${GM}`, { cameraId: 'cpa1' });
    const cleared = await until(async () => { const s = (await screens()).find((x) => x.screen === GM); return s && s.mainCameraId === 'cpa1' && !s.manual ? s : null; }, 3000);
    check('tap: a command to the camera a GM tapped up answers applied and clears manual', r.switched?.length === 1 && !!cleared && await wallIs(W.p, 'cpa1'), brief(r) + ' ' + JSON.stringify(cleared));

    // ── hold: back to the camera before ──
    await show(`layouts/${LA}`, { cameraId: 'cpa2' });
    await until(() => wallIs(W.p, 'cpa2'), 3000);
    r = await show(`layouts/${LA}`, { cameraId: 'cpa3', hold: 3 });
    const heldW = await until(() => wallIs(W.p, 'cpa3'), 2000), heldV = await until(() => viewIs(V.p, 'cpa3'), 2000);
    await sleep(3500);
    const backW = await until(() => wallIs(W.p, 'cpa2'), 2000), backV = await until(() => viewIs(V.p, 'cpa2'), 2000);
    check('hold: both pages show the camera, then go back to the one before when the hold runs out',
      r.switched?.length === 2 && heldW && heldV && backW && backV, brief(r) + ' ' + JSON.stringify([await wallMain(W.p), await viewMain(V.p)]));

    // A GM tap during the hold cancels it on that page; the other page still goes back.
    r = await show(`layouts/${LA}`, { cameraId: 'cpa3', hold: 3 });
    await until(() => wallIs(W.p, 'cpa3'), 2000);
    await W.p.click('#wall #card-cpa1');
    await sleep(3500);
    const tapStays = await until(() => wallIs(W.p, 'cpa1'), 1000), tapOther = await until(() => viewIs(V.p, 'cpa2'), 2000);
    check('hold: a GM tap during a hold cancels it (the tapped camera stays), the other page goes back',
      tapStays && tapOther, JSON.stringify([await wallMain(W.p), await viewMain(V.p)]));

    // Held commands in a row: back to the camera from before the first one, not to the first held camera.
    await show(`layouts/${LA}`, { cameraId: 'cpa2' });
    await until(() => wallIs(W.p, 'cpa2'), 2000);
    await show(`layouts/${LA}`, { cameraId: 'cpa3', hold: 3 });
    await sleep(1500);
    await show(`layouts/${LA}`, { cameraId: 'cpa1', hold: 3 });
    await sleep(2000);   // past the first hold's end
    const midW = await wallIs(W.p, 'cpa1'), midV = await viewIs(V.p, 'cpa1');
    const chainW = await until(() => wallIs(W.p, 'cpa2'), 3000), chainV = await until(() => viewIs(V.p, 'cpa2'), 2000);
    check('hold: in a chain of held commands both pages keep the newest camera, then go back to the camera from before the chain',
      midW && midV && chainW && chainV, JSON.stringify([await wallMain(W.p), await viewMain(V.p)]));

    // ── A reloaded page comes back on the last commanded camera ──
    await show(`layouts/${LA}`, { cameraId: 'cpa1' });
    await until(() => viewIs(V.p, 'cpa1'), 3000);
    await V.p.reload(); await W.p.reload();
    const reV = await until(() => viewIs(V.p, 'cpa1'), 10000), reW = await until(() => wallIs(W.p, 'cpa1'), 10000);
    check('reload: a reloaded wall and view board come back on the last commanded camera', reV && reW,
      JSON.stringify([await wallMain(W.p), await viewMain(V.p)]));

    // ── A replayed hold goes back to the reloaded page's own default camera ──
    await show(`layouts/${LA}`, { cameraId: 'cpa3', hold: 7 });
    await until(() => viewIs(V.p, 'cpa3'), 3000);
    await V.p.reload();
    const rhV = await until(() => viewIs(V.p, 'cpa3'), 5000);
    const rhBack = await until(() => viewIs(V.p, 'cpa0'), 9000), rhW = await until(() => wallIs(W.p, 'cpa1'), 2000);
    check('hold (replayed): a page reloaded during a hold shows the camera, then its own default; the other page goes back to the camera it had',
      rhV && rhBack && rhW, JSON.stringify([await wallMain(W.p), await viewMain(V.p)]));

    // ── A dropped connection: the page registers again; a GM tap made after the replayed command stands ──
    await show(`layouts/${LA}`, { cameraId: 'cpa2' });
    await until(() => wallIs(W.p, 'cpa2'), 3000);
    await W.p.click('#wall #card-cpa0');
    await until(() => wallIs(W.p, 'cpa0'), 2000);
    const since = (await screens()).find((x) => x.screen === GM)?.connectedSince;
    await W.p.evaluate(() => window.__claudiferWall.control.ws.close());
    const again = await until(async () => { const s = (await screens()).find((x) => x.screen === GM); return s && s.connectedSince !== since ? s : null; }, 6000);
    await sleep(500);
    check('reconnect: the wall registers again after a dropped connection, and the replay does not undo a GM tap made after that command',
      !!again && again.mainCameraId === 'cpa0' && again.lastCommand?.result?.applied === false && await wallIs(W.p, 'cpa0'), JSON.stringify(again));

    // ── control-layout, and a show that arrives while the wall builds the new layout ──
    // The wall's camera list answers 1.5 s late, so the show lands mid-build.
    await W.p.route('**/api/cameras', async (route) => { await sleep(1500); await route.continue().catch(() => {}); });
    r = await api('POST', `/api/control/screens/${GM}/layout`, { layout: LB });
    const rs = await show(`screens/${GM}`, { cameraId: 'cpa1' });
    const onB = await until(() => W.p.evaluate((id) => window.__claudiferWall._layout?.id === id && window.__claudiferWall.Ready(), LB), 8000);
    const regB = await until(async () => { const s = (await screens()).find((x) => x.screen === GM); return s && s.layout === LB && s.mainCameraId === 'cpa1' ? s : null; }, 3000);
    await W.p.unroute('**/api/cameras');
    check('layout: a wall in fixed-layout mode switches to the commanded layout and reports it', r.switched?.length === 1 && onB && !!regB, brief(r) + ' ' + JSON.stringify(regB));
    check('show: a camera sent while the wall builds is answered pending and seated once the wall is up',
      rs.switched?.length === 1 && rs.switched[0].pending === true && await wallIs(W.p, 'cpa1'), brief(rs) + ' ' + JSON.stringify(await wallMain(W.p)));
    await W.p.reload();
    const reB = await until(() => W.p.evaluate((id) => window.__claudiferWall?._layout?.id === id && window.__claudiferWall.Ready(), LB), 10000);
    check('layout: a reloaded named wall comes back on the commanded layout', !!reB);

    {
      const T = await open(`/camera-view.html?layout=${LA}&screen=${TV}`);
      await until(async () => (await screens()).some((x) => x.screen === TV));
      r = await api('POST', `/api/control/screens/${TV}/layout`, { layout: LB });
      const tv = await until(() => T.p.evaluate((id) => window.__claudiferGrid._layout?.id === id && document.title === `LookyLooky - ${id}`, LB), 5000);
      const regT = await until(async () => { const s = (await screens()).find((x) => x.screen === TV); return s && s.layout === LB ? s : null; }, 3000);
      check('layout: a named view board switches layout and reports it', r.switched?.length === 1 && tv && !!regT, brief(r));
      check('control pages (named view board): no page errors', T.errors.length === 0, T.errors.join(' | '));
      await T.ctx.close();
    }
    {
      const S = await open(`/wall.html?storyid=1&screen=${SG}`);
      await until(async () => (await screens()).some((x) => x.screen === SG));
      r = await api('POST', `/api/control/screens/${SG}/layout`, { layout: LB });
      check('layout: a wall in story mode does not switch ("layout follows the story")',
        r.notSwitched?.length === 1 && r.notSwitched[0].reason === 'layout follows the story', brief(r));
      await S.ctx.close();
    }

    // ── The dashboard does not register ──
    {
      await sleep(1500);   // the pages closed above have dropped off
      const n0 = (await screens()).length;
      const D = await open('/cameras.html');
      await sleep(1000);
      const n1 = (await screens()).length;
      check('dashboard: cameras.html does not register as a screen', n1 === n0, `${n0} -> ${n1}`);
      await D.ctx.close();
    }

    check('control pages (wall, view board): no page errors', W.errors.length === 0 && V.errors.length === 0, [...W.errors, ...V.errors].join(' | '));
  } catch (err) {
    check('control pages: no exception', false, err.stack);
  } finally {
    for (const o of pages) await o.ctx.close().catch(() => {});
    await browser.close();
    for (const id of [LA, LB, LG]) await api('DELETE', `/api/layouts/${id}`);
    for (const id of CAMS) await api('DELETE', `/api/cameras/${id}`);
  }
  const failed = results.filter((x) => !x).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
