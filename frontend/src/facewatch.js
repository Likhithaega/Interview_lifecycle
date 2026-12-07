// Face check on the live camera preview, run entirely in the browser (MediaPipe BlazeFace).
// No video leaves the device. Logs "multiple_faces" / "no_face" integrity events.
import { useEffect, useRef, useState } from "react";

const CHECK_EVERY_MS = 2000;
const MULTI_CHECKS = 2;      // 2+ faces seen on 2 checks in a row (~4 s) -> event
const NOFACE_CHECKS = 3;     // no face on 3 checks in a row (~6 s) -> event
const COOLDOWN_MS = 20000;   // don't repeat the same event within 20 s
const MIN_CONFIDENCE = 0.6;

let detectorPromise = null;

// Model + runtime are served from /public/mediapipe, so the demo works offline.
function loadDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const { FilesetResolver, FaceDetector } = await import("@mediapipe/tasks-vision");
      const files = await FilesetResolver.forVisionTasks("/mediapipe/wasm");
      return FaceDetector.createFromOptions(files, {
        baseOptions: { modelAssetPath: "/mediapipe/blaze_face_short_range.tflite" },
        runningMode: "VIDEO",
        minDetectionConfidence: MIN_CONFIDENCE
      });
    })().catch((e) => { detectorPromise = null; throw e; });
  }
  return detectorPromise;
}

// active: run the checks; getVideo: returns the <video> showing the camera; log(type, detail)
export function useFaceWatch(active, getVideo, log) {
  const [status, setStatus] = useState("off"); // off | loading | watching | unavailable
  const [faces, setFaces] = useState(null);
  const logRef = useRef(log);
  logRef.current = log;

  useEffect(() => {
    if (!active) { setStatus("off"); return; }
    let stopped = false, timer = null;
    let multi = 0, none = 0;
    const lastLogged = { multiple_faces: 0, no_face: 0 };

    const fire = (type, detail) => {
      const now = Date.now();
      if (now - lastLogged[type] < COOLDOWN_MS) return;
      lastLogged[type] = now;
      logRef.current(type, detail);
    };

    setStatus("loading");
    loadDetector().then((detector) => {
      if (stopped) return;
      setStatus("watching");
      const tick = () => {
        if (stopped) return;
        const v = getVideo();
        if (v && v.readyState >= 2 && v.videoWidth > 0) {
          try {
            const n = detector.detectForVideo(v, performance.now()).detections.length;
            setFaces(n);
            multi = n >= 2 ? multi + 1 : 0;
            none = n === 0 ? none + 1 : 0;
            if (multi >= MULTI_CHECKS) { fire("multiple_faces", `${n} faces in view`); multi = 0; }
            if (none >= NOFACE_CHECKS) { fire("no_face", `no face for ${Math.round((NOFACE_CHECKS * CHECK_EVERY_MS) / 1000)}s`); none = 0; }
          } catch { /* skip this frame */ }
        }
        timer = setTimeout(tick, CHECK_EVERY_MS);
      };
      tick();
    }).catch(() => { if (!stopped) setStatus("unavailable"); });

    return () => { stopped = true; clearTimeout(timer); };
  }, [active, getVideo]);

  return { status, faces };
}
