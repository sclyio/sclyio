// Pure functions: per-frame labels -> time ranges -> flags. No I/O, easy to test and tune.

export const SETTINGS = {
  // A second face must be at least this wide (in the 640 px frame) to count,
  // so tiny false detections in the background are ignored.
  minSecondFacePx: 40,
  // Nose offset from the midpoint of the eyes, as a fraction of eye distance.
  // About 0 facing the camera; ~0.45 is roughly a 40° head turn.
  turnedAwayRatio: 0.45,
  // Gaps this short inside a range are bridged (one missed frame should not split it).
  bridgeGapS: 2,
  // A range must last this long to become a flag.
  minDurationS: { no_face: 5, multiple_faces: 2, turned_away: 8, voice: 4 },
  // Sound: louder than the clip's quiet level by this many dB, and above an absolute floor.
  voiceAboveFloorDb: 12,
  voiceMinDbfs: -50,
};

/** 'ok' | 'no_face' | 'multiple_faces' | 'turned_away' */
export function classifyFrame(faces, s = SETTINGS) {
  if (!faces.length) return 'no_face';
  const [main, ...others] = faces; // sorted largest first
  if (others.some((f) => f.w >= s.minSecondFacePx)) return 'multiple_faces';
  if (headTurn(main) > s.turnedAwayRatio) return 'turned_away';
  return 'ok';
}

/** How far the head is turned sideways: 0 = facing the camera. */
export function headTurn(face) {
  const [rightEye, leftEye, nose] = face.landmarks;
  const eyeDist = Math.hypot(leftEye.x - rightEye.x, leftEye.y - rightEye.y);
  if (eyeDist < 1) return Infinity;
  return Math.abs(nose.x - (rightEye.x + leftEye.x) / 2) / eyeDist;
}

/**
 * samples: [{t, label}] in time order, one every `step` seconds.
 * Returns [{label, start, end}] for every label except 'ok', with short gaps bridged.
 */
export function toRanges(samples, step, s = SETTINGS) {
  const ranges = [];
  const open = new Map(); // label -> range
  for (const { t, label } of samples) {
    for (const [l, r] of open) {
      if (l !== label && t - r.end > s.bridgeGapS) open.delete(l);
    }
    if (label === 'ok') continue;
    const r = open.get(label);
    if (r && t - r.end <= s.bridgeGapS + step) r.end = t + step;
    else {
      const nr = { label, start: t, end: t + step };
      ranges.push(nr);
      open.set(label, nr);
    }
  }
  return ranges;
}

/** levels: dBFS per window -> [{label:'voice', start, end}] */
export function voiceRanges(levels, windowS, s = SETTINGS) {
  if (!levels.length) return [];
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.1)];
  const threshold = Math.max(floor + s.voiceAboveFloorDb, s.voiceMinDbfs);
  const samples = levels.map((db, i) => ({ t: i * windowS, label: db > threshold ? 'voice' : 'ok' }));
  return toRanges(samples, windowS, { ...s, bridgeGapS: 0.6 });
}

const DETAIL = {
  no_face: 'No face visible: left the camera, turned fully away, or camera covered',
  multiple_faces: 'More than one face in view (could also be a photo or poster behind the student)',
  turned_away: 'Head turned away from the screen',
  voice: 'Sustained talking or other sound',
};

/** Keep ranges long enough to matter, as flags. */
export function toFlags(ranges, s = SETTINGS) {
  return ranges
    .filter((r) => r.end - r.start >= s.minDurationS[r.label])
    .map((r) => ({ type: r.label, start_s: round(r.start), end_s: round(r.end), detail: DETAIL[r.label] }))
    .sort((a, b) => a.start_s - b.start_s);
}

const round = (n) => Math.round(n * 10) / 10;
