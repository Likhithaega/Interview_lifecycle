// Face identity in the browser (face-api.js): finds faces and turns each into a 128-number descriptor.
// The backend compares descriptors (same person: distance usually < 0.45; different: > 0.6).
// Models are served from /public/faceapi, so this works offline.
import { useEffect, useRef } from "react";
import { api } from "./api.js";

const MODELS = "/faceapi";
let faceapiPromise = null;

export function loadFaceApi() {
  if (!faceapiPromise) {
    faceapiPromise = (async () => {
      const faceapi = await import("@vladmandic/face-api");
      try { await faceapi.tf.setBackend("webgl"); } catch { /* falls back to cpu */ }
      await faceapi.tf.ready();
      await Promise.all([
        faceapi.nets.ssdMobilenetv1.loadFromUri(MODELS),
        faceapi.nets.tinyFaceDetector.loadFromUri(MODELS),
        faceapi.nets.faceLandmark68Net.loadFromUri(MODELS),
        faceapi.nets.faceRecognitionNet.loadFromUri(MODELS)
      ]);
      return faceapi;
    })().catch((e) => { faceapiPromise = null; throw e; });
  }
  return faceapiPromise;
}

// Head turn: -0.5 (turned one way) .. 0 (facing camera) .. +0.5 (turned the other way).
function yawOf(landmarks) {
  const jaw = landmarks.getJawOutline();
  const nose = landmarks.getNose()[3]; // nose tip
  const left = jaw[0].x, right = jaw[16].x;
  return right === left ? 0 : (nose.x - left) / (right - left) - 0.5;
}

// fast: tiny detector, for live video. Otherwise the slower, more accurate SSD detector (photos, IDs).
// minScore lets ID photos (small, printed) be found.
export async function detectFaces(input, { fast = false, minScore = 0.5, descriptors = true, inputSize = 320 } = {}) {
  const faceapi = await loadFaceApi();
  const opts = fast
    ? new faceapi.TinyFaceDetectorOptions({ inputSize, scoreThreshold: minScore })
    : new faceapi.SsdMobilenetv1Options({ minConfidence: minScore });
  let task = faceapi.detectAllFaces(input, opts).withFaceLandmarks();
  if (descriptors) task = task.withFaceDescriptors();
  const found = await task;
  const width = input.videoWidth || input.naturalWidth || input.width || 1;
  return found.map((f) => ({
    box: f.detection.box,
    widthRatio: f.detection.box.width / width,
    score: f.detection.score,
    yaw: yawOf(f.landmarks),
    descriptor: f.descriptor ? Array.from(f.descriptor) : null
  }));
}

export function distance(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return Math.sqrt(s);
}

// Full-resolution JPEG of a video frame (or an image), scaled down to maxWidth.
export function frameToJpeg(source, maxWidth = 960, quality = 0.85) {
  const w = source.videoWidth || source.naturalWidth || source.width;
  const h = source.videoHeight || source.naturalHeight || source.height;
  if (!w || !h) return null;
  const scale = Math.min(1, maxWidth / w);
  const c = document.createElement("canvas");
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  c.getContext("2d").drawImage(source, 0, 0, c.width, c.height);
  return c;
}

const CHECK_EVERY_MS = 45000;
const MISMATCH_CHECKS = 2; // two mismatching checks in a row (~90 s) -> integrity event

// During the interview: is the person on camera still the one who enrolled? Compared on the backend.
export function useIdentityWatch(active, getVideo, candidateId, log) {
  const logRef = useRef(log);
  logRef.current = log;

  useEffect(() => {
    if (!active || !candidateId) return;
    let stopped = false, timer = null, misses = 0;
    const tick = async () => {
      if (stopped) return;
      const v = getVideo();
      try {
        if (v && v.readyState >= 2 && v.videoWidth > 0) {
          const faces = await detectFaces(v, { fast: true, minScore: 0.5 });
          if (faces.length === 1 && faces[0].descriptor) { // 0 or 2+ faces are already logged by facewatch.js
            const r = await api.identityCheck(candidateId, faces[0].descriptor);
            misses = r.match ? 0 : misses + 1;
            if (misses >= MISMATCH_CHECKS) {
              logRef.current("face_mismatch", `face differs from the verified selfie (distance ${r.distance})`);
              misses = 0;
            }
          }
        }
      } catch { /* skip this check */ }
      if (!stopped) timer = setTimeout(tick, CHECK_EVERY_MS);
    };
    loadFaceApi().then(() => { if (!stopped) timer = setTimeout(tick, 5000); }).catch(() => {});
    return () => { stopped = true; clearTimeout(timer); };
  }, [active, getVideo, candidateId]);
}
