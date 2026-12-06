/**
 * The H.264 copy (server/compat-copy.js), without a LookyLooky instance:
 *   node test/compat.js
 * Needs FFmpeg with libx264 and libx265 on PATH (the Docker image has both).
 * Makes looping H.265 files (704x480 and 1280x720, 15 fps, with audio) and an
 * H.264 one, runs the real CameraManager and media WebSocket on a free port,
 * and checks over real sockets:
 *   - a viewer that subscribes with compat gets H.264 (avc1) of an H.265
 *     camera, with audio, while a normal viewer keeps the H.265 passthrough
 *     and the camera is read once (one source FFmpeg);
 *   - an H.264 camera is served as it is (no copy);
 *   - two compat viewers share one encoder;
 *   - the cap (settings.compat.maxCopies) answers 'compat-full', and a copy
 *     only lingering without viewers makes room;
 *   - idle stop after the last compat viewer leaves;
 *   - the source's problems reach the copy's viewers.
 * Prints the added delay (same frame, copy vs passthrough, at the socket)
 * and, on Linux, the copy's CPU at 704x480 and 1280x720.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
process.env.LOOKY_DATA_DIR = process.env.LOOKY_DATA_DIR || path.join(__dirname, 'out', 'compat-data');
const WebSocket = require('ws');
const P = require('../server/protocol');
const { DEFAULT_SETTINGS, deepMerge } = require('../server/config');
const { CameraManager } = require('../server/cameras');
const { StreamHub } = require('../server/ws-server');
const { compatArgs, CompatPipeline, copyCapKbps } = require('../server/compat-copy');
const { cleanSettings } = require('../server/config');

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = path.join(__dirname, 'out');
const FFMPEG = process.env.LOOKY_FFMPEG || 'ffmpeg';

function makeFile(name, size, codec, secs = 20) {
  const file = path.join(OUT, name);
  if (fs.existsSync(file)) return file;
  const v = codec === 'hevc'
    ? ['-c:v', 'libx265', '-preset', 'fast', '-x265-params', 'keyint=30:min-keyint=30:bframes=0:log-level=error', '-tag:v', 'hvc1']
    : ['-c:v', 'libx264', '-preset', 'fast', '-g', '30', '-bf', '0'];
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=15,noise=alls=10:allf=t`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', String(secs), ...v, '-pix_fmt', 'yuv420p', '-b:v', size.startsWith('1280') ? '2000k' : '1000k', '-c:a', 'aac', '-b:a', '64k', '-shortest', file]);
  return file;
}

/** A media-socket viewer that records what it gets. */
function viewer(port, sub) {
  const v = { json: [], configs: [], chunks: [], audio: 0, problems: [], closed: false };
  v.ws = new WebSocket(`ws://127.0.0.1:${port}/cameras/stream`);
  v.ws.on('open', () => v.ws.send(JSON.stringify({ action: 'subscribe', audio: 'opus', ...sub })));
  v.ws.on('message', (d, bin) => {
    const now = performance.now();
    if (!bin) { v.json.push(JSON.parse(d.toString())); return; }
    const t = d[1];
    if (t === P.MSG.VIDEO_CONFIG) v.configs.push(d.subarray(2, 6).toString());
    else if (t === P.MSG.VIDEO_CHUNK) v.chunks.push({ at: now, pts: Number(d.readBigInt64LE(3)), key: !!(d[2] & 1), catchup: !!(d[2] & 2) });
    else if (t === P.MSG.AUDIO_CHUNK || t === P.MSG.AUDIO_CONFIG) v.audio++;
    else if (t === P.MSG.STREAM_PROBLEM) v.problems.push(d.subarray(7).toString());
    else if (t === P.MSG.STREAM_ERROR) (v.errors = v.errors || []).push(d.subarray(2).toString());
  });
  v.ws.on('close', () => { v.closed = true; });
  v.close = () => new Promise((r) => { if (v.closed) r(); else { v.ws.once('close', r); v.ws.close(); } });
  return v;
}

async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(100); }
  return false;
}

/** CPU of a process, % of one core, over `ms` (Linux /proc only). */
async function cpuOf(pid, ms = 10000) {
  const read = () => {
    const f = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
    return Number(f[11]) + Number(f[12]);   // utime + stime, in clock ticks
  };
  try {
    const a = read(); const t0 = Date.now();
    await sleep(ms);
    const b = read();
    return Math.round(((b - a) / 100) / ((Date.now() - t0) / 1000) * 1000) / 10;   // 100 ticks per second
  } catch { return null; }
}

/** Same frame on two sockets: how much later it reached the second, in ms. */
function addedDelay(base, copy) {
  const byPts = new Map(base.chunks.filter((c) => !c.catchup).map((c) => [Math.round(c.pts / 1000), c.at]));
  const d = [];
  for (const c of copy.chunks) {
    if (c.catchup) continue;
    const ms = Math.round(c.pts / 1000);
    const at = byPts.get(ms) ?? byPts.get(ms - 1) ?? byPts.get(ms + 1);
    if (at !== undefined) d.push(c.at - at);
  }
  // The copy's first GOP is the source's cached one, encoded in a burst: leave the first 2 s out.
  const s = d.slice(30).sort((a, b) => a - b);
  const q = (x) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(x * s.length))]) : null);
  return { matched: d.length, of: copy.chunks.length, p50: q(0.5), p95: q(0.95), max: s.length ? Math.round(s[s.length - 1]) : null };
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  // Sensor-like noise in every frame, so the CPU figures are not those of a flat test card.
  const h265 = makeFile('compat-hevc-704x480.mp4', '704x480', 'hevc');
  const h265hd = makeFile('compat-hevc-1280x720.mp4', '1280x720', 'hevc');
  const h264 = makeFile('compat-h264-704x480.mp4', '704x480', 'h264');
  // 3 s, looped: at each loop the source's timestamps jump a little (audio and video lengths differ).
  const loop = makeFile('compat-hevc-loop.mp4', '352x240', 'hevc', 3);

  const args = compatArgs({ fps: 15, maxWidth: 1280, kbps: 1000 });
  check('encoder args: ultrafast, zerolatency, no B-frames, keyframe every second, width capped, copyts',
    args.join(' ').includes('-preset ultrafast -tune zerolatency') && args.includes('-bf') && args[args.indexOf('-bf') + 1] === '0'
    && args[args.indexOf('-g') + 1] === '15' && args.join(' ').includes("scale='min(iw,1280)':-2") && args.includes('-copyts'));

  // ── the rate cap (copyCapKbps): 3 x the source, at least 0.125 bit per output pixel and frame ──
  {
    const cases = [
      // [what, input, expected kbps]
      ['1280x720 sub stream at 472 kbps: the output-pixel floor (was 590)', { inKbps: 472, width: 1280, height: 720 }, 1728],
      ['704x480 sub stream at 264 kbps: 3 x the source (was 330)', { inKbps: 264, width: 704, height: 480 }, 792],
      ['2560x1440 at 2500 kbps, scaled to 1280: 3 x the source', { inKbps: 2500, width: 2560, height: 1440 }, 7500],
      ['1920x1080, bitrate unknown: floor of the 1280x720 output', { inKbps: 0, width: 1920, height: 1080 }, 1728],
      ['nothing known: floor of 1280x720 at 15 fps', {}, 1728],
      ['704x480 at 25 fps, bitrate unknown', { width: 704, height: 480, fps: 25 }, 1056],
    ];
    for (const [what, o, want] of cases) {
      const got = copyCapKbps({ fps: 15, maxWidth: 1280, ...o });
      check(`rate cap: ${what}`, got === want, `${got} kbps, want ${want}`);
    }
  }
  const settings = deepMerge(DEFAULT_SETTINGS, { ffmpeg: { idleTimeoutMs: 2000 }, compat: { maxCopies: 1 } });
  const cam = (id, url) => ({ id, name: id, enabled: true, sources: [{ label: 'main', url }] });
  // ── timestamp matching, without FFmpeg (CompatPipeline._serverPts) ──
  {
    const F = 66667;    // 15 fps, µs
    const OFF = 5e9;    // server clock = source FFmpeg PTS + OFF
    const run = (fed, out) => {
      const cp = new CompatPipeline({ log() {} }, null, { videoOffset: OFF });
      for (const ff of fed) cp.note(ff + OFF);
      return out.map((x) => cp._serverPts(x) - OFF - x);   // 0 = matched the frame FFmpeg's PTS names
    };
    const frames = (n, from = 0) => Array.from({ length: n }, (_, i) => (from + i) * F);
    const fed = frames(12);
    const drop = fed.filter((_, i) => i !== 4);
    const r1 = run(fed, drop);
    check('timestamps: a frame FFmpeg never puts out is skipped; the offset returns to zero', r1.every((d) => d === 0), r1.join());
    const r2 = run(fed, fed.slice(3));
    check('timestamps: frames dropped at the start (decoder skipping leading frames)', r2.every((d) => d === 0), r2.join());
    // The source jumps +32 ms (a file loop); FFmpeg smooths it away: its output runs 32 ms behind from there.
    const jumped = fed.map((t, i) => (i >= 6 ? t + 32000 : t));
    const r3 = (() => {
      const cp = new CompatPipeline({ log() {} }, null, { videoOffset: OFF });
      for (const ff of jumped) cp.note(ff + OFF);
      return fed.map((x, i) => cp._serverPts(x) - OFF - jumped[i]);   // 0 = the frame it came from
    })();
    check('timestamps: a smoothed jump keeps the 1:1 match', r3.every((d) => d === 0), r3.join());
    const both = jumped.filter((_, i) => i !== 8);
    const r4 = (() => {
      const cp = new CompatPipeline({ log() {} }, null, { videoOffset: OFF });
      for (const ff of jumped) cp.note(ff + OFF);
      const outs = fed.filter((_, i) => i !== 8);
      return outs.map((x, i) => cp._serverPts(x) - OFF - both[i]);
    })();
    check('timestamps: a jump and then a dropped frame', r4.every((d) => d === 0), r4.join());
  }

  // ── settings ──
  {
    const c = (v) => cleanSettings({ compat: v }).compat;
    check('settings: maxCopies 0..64, maxWidth 160..3840 and even, else the defaults',
      JSON.stringify([c({ maxCopies: 'x', maxWidth: 1281 }), c({ maxCopies: 65, maxWidth: 100 }), c({ maxCopies: 0, maxWidth: 'NaN' }), c({ maxCopies: 4.7, maxWidth: 641 })])
      === JSON.stringify([{ maxCopies: 8, maxWidth: 1282 }, { maxCopies: 8, maxWidth: 1280 }, { maxCopies: 0, maxWidth: 1280 }, { maxCopies: 4, maxWidth: 642 }]));
  }

  const store = { settings, cameras: [cam('c265', h265), cam('c265hd', h265hd), cam('c264', h264), cam('cloop', loop), cam('c264new', h264), cam('cfail', h265), cam('cstall', loop)], saveCameras() {} };
  const mgr = new CameraManager(store);
  const hub = new StreamHub(mgr);
  mgr.hub = hub;
  const server = http.createServer();
  hub.attach(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const procs = () => [...mgr.processes].length;

  try {
    // ── a copy asked for before the codec is known: no encoder for H.264 ──
    {
      const u = viewer(port, { cameraId: 'c264new', compat: true });
      const got = await until(() => u.configs.includes('avc1') && u.chunks.length > 5);
      const acks = u.json.map((j) => `${j.type}:${j.compat}`);
      check('unknown codec: the copy waits for the source; H.264 is then served as it is, no encoder',
        got && acks.includes('subscribed:false') && procs() === 1 && !mgr.sessions.get('c264new/main/h264')?.attached, `${acks.join()} ${procs()} FFmpeg`);
      await u.close();
      await until(() => procs() === 0, 5000);   // its source's idle stop, so the counts below are this camera's own
    }
    // ── passthrough and copy of an H.265 camera ──
    const plain = viewer(port, { cameraId: 'c265' });
    check('passthrough viewer gets H.265', await until(() => plain.configs.includes('hvc1') && plain.chunks.length > 10), plain.configs.join());
    check('passthrough viewer: no copy is made for it', procs() === 1, `${procs()} FFmpeg`);
    const t0 = Date.now();
    const copy = viewer(port, { cameraId: 'c265', compat: true });
    const ok = await until(() => copy.configs.includes('avc1') && copy.chunks.some((c) => c.key));
    check('compat viewer gets an H.264 copy (avc1) and a keyframe', ok, `${Date.now() - t0} ms to the first keyframe; acks ${JSON.stringify(copy.json)}`);
    check('compat ack says compat: true', copy.json.some((j) => j.type === 'subscribed' && j.compat === true));
    check('the copy is fed from the running stream: one camera FFmpeg + one encoder', procs() === 2, `${procs()} FFmpeg`);
    await sleep(8000);
    const fpsCopy = copy.chunks.filter((c) => c.at > performance.now() - 5000).length / 5;
    check('the copy runs at the source frame rate (15 fps)', fpsCopy >= 13 && fpsCopy <= 17, `${fpsCopy} fps`);
    check('the copy carries the source audio', copy.audio > 20, `${copy.audio} audio messages`);
    const d = addedDelay(plain, copy);
    check('copy frames keep the source timestamps (same frame matched on both sockets)', d.matched > copy.chunks.length * 0.8, JSON.stringify(d));
    check('added delay of the copy under 150 ms (p50, 704x480 at 15 fps)', d.p50 !== null && d.p50 < 150, `p50 ${d.p50} ms, p95 ${d.p95} ms, max ${d.max} ms`);
    const cs = mgr.sessions.get('c265/main/h264');
    const cpu704 = cs?.active?.proc ? await cpuOf(cs.active.proc.pid, 10000) : null;
    console.log(`INFO  CPU of one copy, 704x480 H.265 -> H.264 at 15 fps: ${cpu704 == null ? 'n/a (no /proc)' : cpu704 + ' % of one core'} (${os.cpus().length} cores: ${os.cpus()[0]?.model})`);
    const info = mgr.stats().sessions.find((x) => x.compat && x.cameraId === 'c265');
    check('statistics: the copy is its own row, marked compat, with codec, size and the delay it adds', !!info && info.videoCodec === 'h264' && info.sourceCodec === 'hevc' && info.width === 704
      && info.addedDelayMs > 0 && Math.abs(info.addedDelayMs - d.p50) < 50,
      info && JSON.stringify({ variant: info.variant, state: info.state, videoCodec: info.videoCodec, sourceCodec: info.sourceCodec, width: info.width, addedDelayMs: info.addedDelayMs, cpuPct: info.cpuPct }));

    // ── shared, H.264 served as is, the cap ──
    const copy2 = viewer(port, { cameraId: 'c265', compat: true });
    check('a second compat viewer shares the encoder', await until(() => copy2.chunks.length > 5) && procs() === 2, `${procs()} FFmpeg`);
    const p264 = viewer(port, { cameraId: 'c264' });
    await until(() => p264.configs.includes('avc1'));
    const c264 = viewer(port, { cameraId: 'c264', compat: true });
    await until(() => c264.chunks.length > 5);
    check('an H.264 camera asked for compat is served as it is (no copy)', c264.json.some((j) => j.type === 'subscribed' && j.compat === false) && !mgr.sessions.has('c264/main/h264'), JSON.stringify(c264.json));
    const full = viewer(port, { cameraId: 'c265hd', compat: true });
    await until(() => full.json.length > 0, 5000);
    check('the cap: a copy past maxCopies is refused with compat-full', full.json.some((j) => j.type === 'compat-full') && !mgr.sessions.has('c265hd/main/h264'), JSON.stringify(full.json));
    await full.close();

    // ── idle stop, and a lingering copy making room ──
    await copy.close(); await copy2.close();
    await sleep(300);
    check('the copy lingers right after its last viewer left', cs.attached && cs.state === 'live');
    const hd = viewer(port, { cameraId: 'c265hd', compat: true });
    check('a lingering copy without viewers makes room under the cap', await until(() => hd.configs.includes('avc1') && hd.chunks.length > 5) && !cs.attached, JSON.stringify(hd.json));
    await sleep(6000);
    const hs = mgr.sessions.get('c265hd/main/h264');
    const cpu720 = hs?.active?.proc ? await cpuOf(hs.active.proc.pid, 10000) : null;
    console.log(`INFO  CPU of one copy, 1280x720 H.265 -> H.264 at 15 fps: ${cpu720 == null ? 'n/a (no /proc)' : cpu720 + ' % of one core'}`);
    const hdBase = viewer(port, { cameraId: 'c265hd' });
    await sleep(6000);
    const dhd = addedDelay(hdBase, hd);
    console.log(`INFO  added delay of the copy, 1280x720: p50 ${dhd.p50} ms, p95 ${dhd.p95} ms (${dhd.matched} frames)`);
    await hdBase.close();
    await hd.close();
    const t1 = Date.now();
    check('idle stop: the copy stops after idleTimeoutMs once its last viewer left', await until(() => !hs.attached && hs.state === 'idle' && !hs.active, 6000), `${Date.now() - t1} ms`);
    check('idle stop: the source no longer feeds it', !hs.src.rawConsumers.has(hs._raw) && !hs.src.followers.has(hs));

    // ── the source's problem reaches the copy's viewers ──
    const c3 = viewer(port, { cameraId: 'c265', compat: true });
    await until(() => c3.chunks.length > 2);
    mgr.sessions.get('c265/main')._setProblem(P.PROBLEM.NO_VIDEO, 'The camera stopped sending video', true);
    check('a problem of the source is sent to the copy\'s viewers', await until(() => c3.problems.includes('The camera stopped sending video'), 2000), JSON.stringify(c3.problems));
    await c3.close(); await plain.close(); await p264.close(); await c264.close();

    // ── the copy failing must never touch the source ──
    {
      const realStart = CompatPipeline.prototype.start;
      CompatPipeline.prototype.start = function () { throw new Error('test: encoder start throws'); };
      const pass = viewer(port, { cameraId: 'cfail' });
      await until(() => pass.chunks.length > 5);
      const bad = viewer(port, { cameraId: 'cfail', compat: true });
      await sleep(3000);
      CompatPipeline.prototype.start = realStart;
      const n0 = pass.chunks.length; await sleep(2000);
      check('encoder start throws: the copy viewer is told, the passthrough viewer keeps its frames',
        (bad.errors || []).some((e) => /could not be made/.test(e)) && pass.chunks.length - n0 >= 25 && mgr.sessions.get('cfail/main').state === 'live',
        `copy errors ${JSON.stringify(bad.errors)}, passthrough +${pass.chunks.length - n0} frames in 2 s`);
      await bad.close(); await pass.close();
      // A stalled encoder: it never reads its input.
      CompatPipeline.prototype.start = function () {
        const s = this.session;
        const proc = require('child_process').spawn(process.execPath, ['-e', 'process.stdin.pause(); setInterval(() => {}, 1000)'], { stdio: ['pipe', 'pipe', 'pipe'] });
        this.proc = proc;
        s.manager.trackProcess(proc);
        proc.stdin.on('error', () => {});
        proc.on('close', (code, signal) => { this.exited = true; s.manager.untrackProcess(proc); this.emit('exit', code, signal, 'stalled'); });
        proc.stdin.write(this.init);
      };
      const pass2 = viewer(port, { cameraId: 'cstall' });
      await until(() => pass2.chunks.length > 5);
      const st = viewer(port, { cameraId: 'cstall', compat: true });
      await sleep(2000);
      const n1 = pass2.chunks.length; await sleep(4000);
      CompatPipeline.prototype.start = realStart;
      check('encoder stalled: the passthrough viewer of the same source keeps its frames', pass2.chunks.length - n1 >= 50,
        `+${pass2.chunks.length - n1} frames in 4 s`);
      await st.close(); await pass2.close();
    }

    // ── the source gives up: the copy's viewers see its error, as passthrough viewers do ──
    {
      const pv = viewer(port, { cameraId: 'cloop' });
      await until(() => pv.chunks.length > 5);
      const cv = viewer(port, { cameraId: 'cloop', compat: true });
      await until(() => cv.chunks.length > 5);
      check('statistics: a copy is not counted as another stream', mgr.stats().activeStreams === [...mgr.sessions.values()].filter((x) => !x.compat && x.active && !x.active.exited).length
        && mgr.stats().sessions.some((x) => x.compat && x.cameraId === 'cloop'));
      const src = mgr.sessions.get('cloop/main');
      src.restarts = Array.from({ length: 10 }, () => Date.now());
      src._backoff('The camera stopped sending video', true);
      await sleep(500);
      check('source failed: the copy viewer gets the same error as the passthrough viewer',
        (cv.errors || []).includes('The camera stopped sending video') && (pv.errors || []).includes('The camera stopped sending video') && mgr.sessions.get('cloop/main/h264').state === 'failed',
        JSON.stringify({ copy: cv.errors, pass: pv.errors }));
      await cv.close(); await pv.close();
      await sleep(2500);
    }

    // ── timestamps across a jump in the source's (a file loop) ──
    const lp = viewer(port, { cameraId: 'cloop' });
    await until(() => lp.chunks.length > 5);
    const lc = viewer(port, { cameraId: 'cloop', compat: true });
    await sleep(9000);
    const dl = addedDelay(lp, lc);
    check('copy frames keep the source timestamps across a timestamp jump (3 file loops)', dl.matched >= lc.chunks.length - 2, JSON.stringify(dl));
    await lp.close(); await lc.close();
  } catch (err) {
    check('no exception', false, err.stack);
  } finally {
    mgr.shutdown();
    server.close();
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  setTimeout(() => process.exit(failed ? 1 : 0), 500);
})();
