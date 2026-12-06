'use strict';
/**
 * The H.264 copy: a low-delay H.264 re-encode of one camera stream, for
 * viewers whose browser cannot decode the stream's own codec (a Windows 10
 * Chrome that says it plays H.265, then fails every frame, and whose <video>
 * fallback fails too).
 *
 *   - Made on demand: it runs only while a viewer subscribed with
 *     `compat: true` watches it (plus the usual idle linger), and all such
 *     viewers of one stream share one encoder.  Viewers that can decode the
 *     original are not touched: they stay on the passthrough stream.
 *   - Fed from the stream LookyLooky already has.  The copy is a raw-fMP4
 *     consumer of the camera's own StreamSession (like the thumbnails in
 *     mjpeg.js): no second connection to the camera or the recorder, and
 *     the passthrough FFmpeg is never restarted for it.  Whatever the source
 *     session does (recorder first, camera fallback, restarts, "no picture"
 *     covers) the copy follows: a reset of the source restarts the encoder
 *     at the source's next keyframe, its problems are passed on as they are.
 *   - Audio is not re-encoded: the copy's viewers get the source's own
 *     audio messages (StreamSession.followers).
 *   - Video timestamps stay on the source's clock: each frame the encoder
 *     puts out takes the server PTS of the frame it was made from, found
 *     among the frames still waiting by the step the output's own PTS took
 *     since the last match (_serverPts).  A frame FFmpeg never put out is
 *     skipped, so nothing drifts.  So A/V sync holds and the viewers' delay reports include the
 *     time the encoder takes.  (FFmpeg's own -copyts timestamps are not
 *     enough: it smooths a jump in the source's timestamps away, measured at
 *     a file loop, and the copy then drifts off the audio.)
 *
 * At most settings.compat.maxCopies run at once (CameraManager.compatSession).
 */

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { Fmp4Parser } = require('./fmp4');
const P = require('./protocol');
const { StreamSession, FMP4_FLAGS, nowUs } = require('./stream-session');

const STDIN_MAX = 4 * 1024 * 1024;   // encoder this far behind: restart it rather than queue

// The copy's rate cap. libx264 ultrafast needs several times an H.265
// source's bitrate for the same picture, so a cap near the source's bitrate
// (1.25 x until 2026-12) starved low-bitrate sub streams: blocky picture.
// Now -crf 23 decides the quality and the cap only stops runaway bitrate:
// 3 x the source, and never under 0.125 bit per output pixel and frame (the
// figure used before when the source's bitrate was unknown). Measured on a
// 1280x720 15 fps 500 kbps H.265 source: SSIM 0.919 -> 0.958, CPU 9 -> 10 %
// of one core, encoder delay unchanged. -bufsize stays = -maxrate (1 s).
const CAP_SRC_FACTOR = 3;
const CAP_FLOOR_BPP = 0.125;

/**
 * Rate cap (kbps) of one copy. `inKbps`: the source's bitrate (0 = unknown);
 * `width`/`height`: the source size; the floor uses the output size, after
 * scaling to `maxWidth`.
 */
function copyCapKbps({ inKbps, width, height, fps, maxWidth }) {
  const sw = width || 1280;
  const w = Math.min(sw, maxWidth || 1280);
  const h = (height || 720) * (w / sw);
  const floor = (w * h * (fps || 15) * CAP_FLOOR_BPP) / 1000;
  return Math.round(Math.max(inKbps > 0 ? inKbps * CAP_SRC_FACTOR : 0, floor));
}

/** FFmpeg arguments for one copy: fMP4 of the source in on stdin, H.264 fMP4 out on stdout. */
function compatArgs({ fps, maxWidth, kbps }) {
  const g = String(Math.max(1, Math.round(fps || 15)));          // a keyframe about every second
  const rate = Math.max(300, Math.round(kbps || 0)) + 'k';       // the cap: see copyCapKbps
  return ['-hide_banner', '-nostdin', '-loglevel', 'warning',
    // Slice threads only: frame threads hold frames back (one per thread).
    // No +nobuffer: the probed packet is the GOP's keyframe (see CLAUDE.md).
    '-flags', 'low_delay', '-thread_type', 'slice', '-probesize', '65536', '-analyzeduration', '0',
    '-f', 'mp4', '-i', 'pipe:0',
    '-map', '0:v:0', '-an', '-sn', '-dn', '-copyts', '-fps_mode', 'passthrough',
    '-vf', `scale='min(iw,${maxWidth})':-2,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'main',
    '-bf', '0', '-g', g, '-keyint_min', g, '-sc_threshold', '0',
    '-crf', '23', '-maxrate', rate, '-bufsize', rate,
    ...FMP4_FLAGS, 'pipe:1'];
}

class CompatPipeline extends EventEmitter {
  /** `source` is the source's Pipeline whose init started this one: its offset maps our PTS onto the server clock. */
  constructor(session, init, source) {
    super();
    this.session = session;
    this.init = init;
    this.source = source;
    this.proc = null;
    this.exited = false;
    this.startedAt = Date.now();
    this.stderrTail = '';
    this.offset = null;
    this.pending = [];          // { pts: server PTS, ff: source FFmpeg PTS } of frames fed, not yet out; by pts
    this.last = null;           // last match: { ff, x: the output PTS it matched }
    this.skipped = 0;           // frames fed that never came out
  }

  start() {
    const s = this.session;
    const settings = s.manager.store.settings;
    const c = settings.compat || {};
    const src = s.src;
    const v = s.manager.variantInfo(s.cameraId, s.label) || {};
    const maxWidth = Number(c.maxWidth) || 1280;
    const fps = v.fps || (src && src._bpsSample.fps) || 15;
    // The source's bitrate: measured (every 2 s), or else from its cached GOP
    // (0 = unknown: copyCapKbps then uses its floor alone).
    let inKbps = src && src._bpsSample.inBps ? (src._bpsSample.inBps * 8) / 1000 : 0;
    const gop = src ? src.gop : [];
    if (!inKbps && gop.length > 4) {
      const ptsOf = (m) => Number(m.readBigInt64LE(3));
      const sec = (ptsOf(gop[gop.length - 1]) - ptsOf(gop[0])) / 1e6;
      if (sec >= 0.25) inKbps = (gop.reduce((n, m) => n + m.length, 0) * 8) / 1000 / sec;
    }
    const kbps = copyCapKbps({ inKbps, width: v.width, height: v.height, fps, maxWidth });
    const args = compatArgs({ fps, maxWidth, kbps });
    s.log(`spawn H.264 copy (${v.videoCodec || 'source'} ${v.width || '?'}x${v.height || '?'} -> h264, max ${Math.round(kbps)} kbps)`);
    const proc = spawn(settings.ffmpeg.path || 'ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    s.manager.trackProcess(proc);

    const vp = new Fmp4Parser();
    vp.on('init', (init) => {
      const track = [...init.tracks.values()].find((t) => t.kind === 'video');
      if (track) this.emit('video-init', track, init.raw);
    });
    vp.on('fragment', (f) => {
      let first = true;
      for (const smp of f.samples) {
        if (smp.kind !== 'video') continue;
        this.emit('video-sample', this._serverPts(smp.ptsUs), smp.isKey, smp.data, first ? f : null);
        first = false;
      }
    });
    vp.on('error', (e) => { s.log(`H.264 copy parse: ${e.message}`); this.kill(); });
    proc.stdout.on('data', (d) => vp.push(d));
    proc.stderr.on('data', (d) => { this.stderrTail = (this.stderrTail + d).slice(-4000); });
    proc.stdin.on('error', () => { /* encoder went away: 'close' follows */ });
    proc.on('error', (err) => { this.stderrTail += `\nspawn ${err.code || ''} ${err.message}`; });
    proc.on('close', (code, signal) => {
      this.exited = true;
      s.manager.untrackProcess(proc);
      this.emit('exit', code, signal, this.stderrTail);
    });
    proc.stdin.write(this.init);
  }

  /**
   * The server PTS of the frame the encoder just put out (`ptsUs`, FFmpeg's
   * own, -copyts).  FFmpeg's PTS alone are not exact: it smooths a jump in
   * the source's timestamps away (measured at a file loop).  So the match
   * is relative: the output's step since the last match is applied to the
   * last matched frame, and the waiting frame nearest to that wins; older
   * waiting frames were dropped by FFmpeg and go.  The first match is by
   * FFmpeg's PTS directly (no jump has happened yet).
   */
  _serverPts(ptsUs) {
    if (this.pending.length) {
      const target = this.last ? this.last.ff + (ptsUs - this.last.x) : ptsUs;
      let k = 0;
      for (let i = 1; i < this.pending.length; i++) {
        if (Math.abs(this.pending[i].ff - target) < Math.abs(this.pending[k].ff - target)) k = i;
        else if (this.pending[i].ff > target) break;
      }
      this.skipped += k;
      const e = this.pending.splice(0, k + 1)[k];
      this.last = { ff: e.ff, x: ptsUs };
      return e.pts;
    }
    // Fed without a PTS (should not happen): FFmpeg's own, on the source's clock.
    if (this.offset === null) this.offset = this._offsetFor(ptsUs);
    return ptsUs + this.offset;
  }

  /**
   * With -copyts the copy's PTS are the source FFmpeg's, so the source
   * pipeline's offset puts them on the server clock.  Should that not hold,
   * fall back to "now", as Pipeline does.
   */
  _offsetFor(ptsUs) {
    const off = this.source && this.source.videoOffset;
    if (off != null && Math.abs(ptsUs + off - nowUs()) < 5e6) return off;
    this.session.log('H.264 copy: timestamps do not match the source — re-based on arrival');
    return nowUs() - ptsUs;
  }

  /** Remember a frame fed to the encoder: its server PTS and the source FFmpeg's (= the copy's with -copyts). */
  note(pts) {
    const off = this.source && this.source.videoOffset;
    const e = { pts, ff: off != null ? pts - off : pts };
    // Sorted insert (a source with B-frames feeds them out of order); bounded.
    let i = this.pending.length;
    while (i > 0 && this.pending[i - 1].pts > pts) i--;
    this.pending.splice(i, 0, e);
    if (this.pending.length > 300) this.pending.shift();
  }

  write(frag, pts) {
    const p = this.proc;
    if (!p || this.exited || !p.stdin.writable) return;
    if (pts !== undefined) this.note(pts);
    if (p.stdin.writableLength > STDIN_MAX) {
      this.stderrTail += '\nThe H.264 copy cannot keep up';
      this.kill(true);
      return;
    }
    p.stdin.write(frag);
  }

  kill(hard = false) {
    if (!this.proc || this.exited) return;
    try { this.proc.stdin.end(); } catch { /* gone */ }
    try { this.proc.kill(hard ? 'SIGKILL' : 'SIGTERM'); } catch { /* gone */ }
    const p = this.proc;
    setTimeout(() => { if (!this.exited) try { p.kill('SIGKILL'); } catch { /* gone */ } }, 3000).unref();
  }
}

/**
 * A StreamSession whose pipeline is the encoder above.  Viewers, the GOP
 * cache, backpressure and the wire messages are the base class's; only the
 * lifecycle differs (no camera of its own: it follows `src`).
 */
class CompatSession extends StreamSession {
  constructor(manager, cameraId, label, src) {
    super(manager, cameraId, label);
    this.compat = true;
    this.src = src;               // the passthrough StreamSession of the same camera and variant
    this.attached = false;
    // Called from the source's own fan-out: nothing that goes wrong here may
    // reach the source stream and its passthrough viewers (_guard).
    this._raw = {
      onInit: (init) => this._guard(() => this._startEncoder(init)),
      onFragment: (frag, hasKey, pts) => this._guard(() => { if (this.active) this.active.write(frag, pts); }),
      onReset: () => this._guard(() => this._sourceReset()),
      onProblem: (p) => this._guard(() => this._sourceProblem(p)),
    };
  }

  log(msg) { console.log(`[stream ${this.cameraId}/${this.label} h264] ${msg}`); }

  /** Run a source callback; on an exception, this copy fails (its viewers are told) and the source goes on. */
  _guard(fn) {
    try { fn(); } catch (err) {
      try {
        this.log(`failed: ${err && err.stack || err}`);
        const p = this.active;
        this.active = null;
        if (p) { p.removeAllListeners(); p.kill(true); }
        const text = 'The H.264 copy of this camera could not be made';
        this.lastError = text;
        this._broadcast(P.streamError(text), true);
        this._setProblem(P.PROBLEM.CAMERA, text, true);
        this.stop('failed');
      } catch { /* never into the source */ }
    }
  }

  /**
   * The source gave up (maxRestarts): its viewers get its STREAM_ERROR, and
   * so do this copy's.  A new viewer, of either, starts the source again,
   * and with it this copy (_startEncoder).
   */
  _sourceFailed(why) {
    const p = this.active;
    this.active = null;
    if (p) { p.removeAllListeners(); p.kill(); }
    if (!this.attached) return;
    this.lastError = why || 'Stream failed';
    this._broadcast(P.streamError(this.lastError), true);
    this.state = 'failed';
    this._srcFailed = true;
  }

  /**
   * The source turned out to be H.264 (its codec was not known when this
   * copy was asked for): no encoder.  Its viewers move to the source itself,
   * told so with a `subscribed` ack saying compat: false.
   */
  _handOver() {
    this.log('the stream is H.264 already — its viewers get it as it is');
    const src = this.src;
    for (const c of [...this.clients]) {
      this.clients.delete(c);
      c.session = src;
      c.configSent = false;
      c.json?.({ type: 'subscribed', cameraId: this.cameraId, quality: this.label, compat: false });
      src.addClient(c);
    }
    this.stop('idle');
  }

  ensureRunning() {
    clearTimeout(this.idleTimer); this.idleTimer = null;
    if (this.attached && this.state === 'failed') this._detach();   // a new viewer tries again
    if (this.attached) { this.src.ensureRunning(); return; }          // (restarts a source that gave up)
    this.attached = true;
    this.restarts = [];
    this.state = 'starting';
    this._startedAt = Date.now();
    this.problem = this.src.problem;
    this.lastError = this.src.state === 'failed' ? this.src.lastError : null;
    this.src.followers.add(this);
    if (this.src.audioTrack) this._onAudioInit(this.src.audioTrack);
    this.src.addRaw(this._raw);   // starts the source if needed; replays its init and GOP when it has them
  }

  _detach() {
    if (!this.attached) return;
    this.attached = false;
    this.src.followers.delete(this);
    this.src.removeRaw(this._raw);
  }

  stop(reason = 'idle') {
    this._detach();
    super.stop(reason);
  }

  /** Never kept warm: it exists for its viewers only. */
  _scheduleIdle() {
    if (this.consumerCount > 0) return;
    clearTimeout(this.idleTimer);
    const ms = this.manager.store.settings.ffmpeg.idleTimeoutMs ?? 30000;
    this.idleTimer = setTimeout(() => {
      if (this.consumerCount === 0) { this.log('idle — stopping'); this.stop('idle'); }
    }, ms);
  }

  /** The source has (new) init: start the encoder afresh on it.  Its GOP follows. */
  _startEncoder(init) {
    if (!this.attached) return;
    if (this.active) {
      const old = this.active;
      old.removeAllListeners();
      old.kill();
      this.active = null;
      if (this.liveSince) this._dropPicture();
    }
    if (this.state === 'failed' && !this._srcFailed) return;   // (the copy's own failure: a new viewer retries)
    this._srcFailed = false;
    // Asked for before the codec was known: an H.264 stream needs no copy.
    if (this.src.track && this.src.track.codec === 'h264') { setImmediate(() => this._handOver()); return; }
    this.state = 'starting';
    this.addedMs = null;
    this._startedAt = Date.now();
    if (this.src.audioTrack && !this.audioConfigMsg) this._onAudioInit(this.src.audioTrack);
    const p = new CompatPipeline(this, init, this.src.active);
    this.active = p;
    p.on('video-init', (track, raw) => this._onVideoInit(p, track, raw));
    p.on('video-sample', (pts, isKey, data, frag) => this._onVideoSample(p, pts, isKey, data, frag));
    p.on('exit', (code, signal, tail) => this._onExit(p, code, signal, tail));
    p.start();
  }

  /** The source lost its picture (or is being recycled away): wait for its next init. */
  _sourceReset() {
    const p = this.active;
    this.active = null;
    if (p) { p.removeAllListeners(); p.kill(); }
    if (!this.attached) return;
    this._dropPicture();
    this.addedMs = null;
    if (this.state !== 'failed') { this.state = 'starting'; this._startedAt = Date.now(); }
  }

  /** The source's "no picture" reasons are this copy's, word for word. */
  _sourceProblem(p) {
    if (!p) { this._clearProblem(); return; }
    this.lostAt = p.since;
    this._setProblem(p.kind, p.text, true);
  }

  _onExit(p, code, signal, tail) {
    if (p !== this.active) return;
    this.active = null;
    if (!this.attached || ['idle', 'stopped', 'failed'].includes(this.state)) return;
    const lastLine = String(tail || '').split('\n').map((l) => l.trim()).filter(Boolean).pop();
    const why = lastLine || `FFmpeg exited (${signal || code})`;
    this.lastError = why;
    this.log(`exited: ${why}`);
    this._dropPicture();
    if (this.consumerCount === 0) { this.stop('idle'); return; }
    const ff = this.manager.store.settings.ffmpeg;
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < (ff.restartWindowMs || 300000));
    this.restarts.push(now);
    this.stats.restarts++;
    if (this.restarts.length > (ff.maxRestarts || 10)) {
      const text = 'The H.264 copy of this camera could not be made';
      this.log(`giving up after ${this.restarts.length - 1} restarts`);
      this._broadcast(P.streamError(text), true);
      this._setProblem(P.PROBLEM.CAMERA, text, true);
      this.stop('failed');
      return;
    }
    this.state = 'backoff';
    // Re-attaching replays the source's init and GOP, which starts a new encoder.
    this.restartTimer = setTimeout(() => {
      if (!this.attached || this.state !== 'backoff') return;
      this.src.removeRaw(this._raw);
      this.state = 'starting';
      this._startedAt = Date.now();
      this.src.addRaw(this._raw);
    }, Math.min(10000, 1000 * this.restarts.length));
  }

  /**
   * How much later than the source's each frame goes out (the same frame,
   * by its PTS): a moving average for the statistics page, from 2 s after
   * the copy went live (its first GOP is the source's cached one, encoded
   * in a burst).
   */
  _onVideoSample(p, pts, isKey, data, frag) {
    const sent = this.src.sentAt;
    const ms = Math.round(pts / 1000);
    const t = sent && (sent.get(ms) ?? sent.get(ms - 1) ?? sent.get(ms + 1));
    if (t !== undefined && this.liveSince && Date.now() - this.liveSince > 2000) {
      const d = (nowUs() - t) / 1000;
      this.addedMs = this.addedMs == null ? d : this.addedMs * 0.95 + d * 0.05;
    }
    super._onVideoSample(p, pts, isKey, data, frag);
  }

  /** A copy that gets the source's frames but puts nothing out is restarted. */
  _watchdog() {
    const p = this.active;
    const now = Date.now();
    if (p && !p.exited && this.src.state === 'live' && now - this.src.lastVideoAt < 2000) {
      const limit = this.manager.store.settings.ffmpeg.stallTimeoutMs || 10000;
      if (this.state === 'starting' && now - this._startedAt > limit) {
        this.log(`no picture within ${limit / 1000} s — restarting`);
        p.stderrTail += '\nThe H.264 copy gave no picture';
        p.kill(true);
      } else if (this.state === 'live' && now - this.lastVideoAt > limit) {
        this.log('stalled — restarting');
        p.stderrTail += '\nThe H.264 copy stopped';
        p.kill(true);
      }
    }
    if (p) this._sampleRates(now);
  }

  _recycle() { /* follows the source's recycles (a new init) */ }

  retryMulticast() { return false; }

  info() {
    const base = super.info();
    return {
      ...base, compat: true,
      // How the source gets its picture; the copy itself is made here.
      multicast: false, multicastWanted: false, dvrWanted: base.dvrWanted, dvr: !!this.src.active?.dvr, dvrError: null,
      relayWanted: base.relayWanted, relay: !!this.src.active?.relay, relayError: null,
      sourceCodec: this.src.track?.codec || this.manager.variantInfo(this.cameraId, this.label)?.videoCodec || null,
      sourceWidth: this.src.track?.width || null, sourceHeight: this.src.track?.height || null,
      // What the copy adds: how much later its frames go out than the source's.
      addedDelayMs: this.addedMs != null && this.state === 'live' ? Math.round(this.addedMs) : null,
    };
  }
}

module.exports = { CompatSession, CompatPipeline, compatArgs, copyCapKbps };
