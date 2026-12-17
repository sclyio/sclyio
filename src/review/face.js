// Face detection with YuNet (OpenCV Zoo, MIT license), run through ONNX Runtime.
// The model takes a 640x640 BGR image and finds faces with five landmarks:
// right eye, left eye, nose tip, right mouth corner, left mouth corner
// ("right" meaning the person's right, which is on the left of the image).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const INPUT_SIZE = 640;
const STRIDES = [8, 16, 32];
export const MODEL_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../models/face_detection_yunet_2023mar.onnx');

export async function loadFaceDetector({ modelPath = MODEL_PATH, scoreThreshold = 0.7, nmsThreshold = 0.3 } = {}) {
  const ort = await import('onnxruntime-node');
  const session = await ort.InferenceSession.create(modelPath, { intraOpNumThreads: 2, interOpNumThreads: 1 });
  const S = INPUT_SIZE;
  const input = new Float32Array(3 * S * S);

  /** frame: Buffer of S*S*3 bytes, BGR, row-major. Returns faces sorted by size. */
  async function detect(frame) {
    const plane = S * S;
    for (let i = 0, p = 0; i < plane; i++, p += 3) {
      input[i] = frame[p];
      input[plane + i] = frame[p + 1];
      input[2 * plane + i] = frame[p + 2];
    }
    const out = await session.run({ input: new ort.Tensor('float32', input, [1, 3, S, S]) });
    return nms(decode(out, S, scoreThreshold), nmsThreshold).sort((a, b) => b.w * b.h - a.w * a.h);
  }
  return { detect };
}

/** Turn the raw per-cell predictions into boxes (same maths as OpenCV's FaceDetectorYN). */
export function decode(out, size, threshold) {
  const faces = [];
  for (const s of STRIDES) {
    const cols = size / s;
    const rows = size / s;
    const cls = out[`cls_${s}`].data;
    const obj = out[`obj_${s}`].data;
    const bbox = out[`bbox_${s}`].data;
    const kps = out[`kps_${s}`].data;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]));
        if (score < threshold) continue;
        const cx = (c + bbox[i * 4]) * s;
        const cy = (r + bbox[i * 4 + 1]) * s;
        const w = Math.exp(bbox[i * 4 + 2]) * s;
        const h = Math.exp(bbox[i * 4 + 3]) * s;
        const pts = [];
        for (let k = 0; k < 5; k++) pts.push({ x: (kps[i * 10 + 2 * k] + c) * s, y: (kps[i * 10 + 2 * k + 1] + r) * s });
        faces.push({ x: cx - w / 2, y: cy - h / 2, w, h, score, landmarks: pts });
      }
    }
  }
  return faces;
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));

function iou(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

export function nms(faces, threshold) {
  const sorted = [...faces].sort((a, b) => b.score - a.score);
  const keep = [];
  for (const f of sorted) if (keep.every((k) => iou(k, f) <= threshold)) keep.push(f);
  return keep;
}
