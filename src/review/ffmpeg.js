// Thin wrappers around the ffmpeg binary. Everything streams, so an hour of video
// never has to fit in memory.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** FFMPEG_PATH, else the bundled ffmpeg-static binary, else ffmpeg on PATH. */
export function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    const p = require('ffmpeg-static');
    if (p && fs.existsSync(p)) return p;
  } catch { /* not installed */ }
  return 'ffmpeg';
}

export function ffmpegAvailable() {
  const r = spawnSync(ffmpegPath(), ['-hide_banner', '-version'], { stdio: 'ignore' });
  return r.status === 0;
}

function run(args, onData) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr = (stderr + d).slice(-4000)));
    if (onData) proc.stdout.on('data', onData);
    else proc.stdout.resume();
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed (${code}): ${stderr.trim()}`))));
  });
}

/**
 * Decode `fps` frames per second, each scaled to fit size x size and padded at the
 * bottom/right (so detector coordinates need no offset). Calls onFrame(bgrBuffer, index)
 * one frame at a time and waits for it before reading on.
 */
export async function forEachFrame(file, { fps, size }, onFrame) {
  const frameBytes = size * size * 3;
  let pending = Buffer.alloc(0);
  let index = 0;
  let chain = Promise.resolve();
  let failure = null;
  await run([
    '-i', file,
    '-an',
    '-vf', `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:0:0:black`,
    '-pix_fmt', 'bgr24', '-f', 'rawvideo', 'pipe:1',
  ], (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= frameBytes) {
      const frame = pending.subarray(0, frameBytes);
      pending = pending.subarray(frameBytes);
      const i = index++;
      chain = chain.then(() => (failure ? null : onFrame(Buffer.from(frame), i))).catch((e) => { failure = e; });
    }
  });
  await chain;
  if (failure) throw failure;
  return index;
}

/**
 * Loudness of the audio track in dBFS, one value per `windowMs`.
 * Returns [] when the recording has no audio.
 */
export async function audioLevels(file, { windowMs = 50, sampleRate = 16000 } = {}) {
  const perWindow = Math.round((sampleRate * windowMs) / 1000);
  const levels = [];
  let sumSq = 0;
  let n = 0;
  let carry = null;
  try {
    await run(['-i', file, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', 'pipe:1'], (chunk) => {
      let buf = carry ? Buffer.concat([carry, chunk]) : chunk;
      const usable = buf.length - (buf.length % 2);
      carry = usable < buf.length ? buf.subarray(usable) : null;
      for (let i = 0; i < usable; i += 2) {
        const s = buf.readInt16LE(i) / 32768;
        sumSq += s * s;
        if (++n === perWindow) {
          levels.push(10 * Math.log10(sumSq / n + 1e-12));
          sumSq = 0;
          n = 0;
        }
      }
    });
  } catch (err) {
    // No audio stream (camera only) is normal, not a failure.
    if (/does not contain any stream|matches no streams|Output file is empty/i.test(err.message)) return [];
    throw err;
  }
  return levels;
}

/** Rewrite a WebM clip with an index and duration so the player can seek. */
export async function remuxSeekable(input, output) {
  const tmp = `${output}.tmp.webm`;
  await run(['-y', '-i', input, '-c', 'copy', '-f', 'webm', tmp]);
  fs.renameSync(tmp, output);
}
