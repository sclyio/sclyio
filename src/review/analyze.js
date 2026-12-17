import { forEachFrame, audioLevels } from './ffmpeg.js';
import { INPUT_SIZE } from './face.js';
import { classifyFrame, toRanges, voiceRanges, toFlags } from './classify.js';

const AUDIO_WINDOW_S = 0.05;

/**
 * Scan one recording. Returns { flags, duration_s, frames }.
 * flags: [{type, start_s, end_s, detail}] with times from the start of the clip.
 */
export async function analyzeRecording(file, detector, { fps = 1 } = {}) {
  const step = 1 / fps;
  const samples = [];
  const frames = await forEachFrame(file, { fps, size: INPUT_SIZE }, async (frame, i) => {
    samples.push({ t: i * step, label: classifyFrame(await detector.detect(frame)) });
  });
  const levels = await audioLevels(file, { windowMs: AUDIO_WINDOW_S * 1000 });
  const ranges = [...toRanges(samples, step), ...voiceRanges(levels, AUDIO_WINDOW_S)];
  const duration = Math.max(frames * step, levels.length * AUDIO_WINDOW_S);
  return { flags: toFlags(ranges), duration_s: Math.round(duration * 10) / 10, frames };
}
