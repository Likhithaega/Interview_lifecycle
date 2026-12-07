// Mobile phone check on the live camera preview, run entirely in the browser
// (MediaPipe object detector, EfficientDet-Lite0). No video leaves the device for this check.
// Logs a "phone_detected" integrity event when a phone is seen on 2 checks in a row.
import { useEffect, useRef, useState } from "react";

const CHECK_EVERY_MS = 1500;
const PHONE_CHECKS = 2;      // seen on 2 checks in a row (~3 s) -> event
const COOLDOWN_MS = 30000;   // don't repeat the event within 30 s
const MIN_SCORE = 0.4;

let detectorPromise = null;

// Model + runtime are served from /public/mediapipe, so the demo works offline.
function loadDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      const { FilesetResolver, ObjectDetector } = await import("@mediapipe/tasks-vision");
      const files = await FilesetResolver.forVisionTasks("/mediapipe/wasm");
      return ObjectDetector.createFromOptions(files, {
        baseOptions: { modelAssetPath: "/mediapipe/efficientdet_lite0.tflite" },
        runningMode: "VIDEO",
        scoreThreshold: MIN_SCORE,
        maxResults: 3,
        categoryAllowlist: ["cell phone"]
      });
    })().catch((e) => { detectorPromise = null; throw e; });
  }
  return detectorPromise;
}

// active: run the checks; getVideo: returns the <video> showing the camera; log(type, detail)
export function usePhoneWatch(active, getVideo, log) {
  const [status, setStatus] = useState("off"); // off | loading | watching | unavailable
  const [phone, setPhone] = useState(false);
  const logRef = useRef(log);
  logRef.current = log;

  useEffect(() => {
    if (!active) { setStatus("off"); setPhone(false); return; }
    let stopped = false, timer = null, seen = 0, lastLogged = 0, lastTs = 0;

    setStatus("loading");
    loadDetector().then((detector) => {
      if (stopped) return;
      setStatus("watching");
      const tick = () => {
        if (stopped) return;
        const v = getVideo();
        if (v && v.readyState >= 2 && v.videoWidth > 0) {
          try {
            const ts = Math.max(performance.now(), lastTs + 1); // timestamps must increase
            lastTs = ts;
            const hits = detector.detectForVideo(v, ts).detections;
            const best = Math.max(0, ...hits.map((d) => d.categories[0]?.score || 0));
            setPhone(hits.length > 0);
            seen = hits.length ? seen + 1 : 0;
            if (seen >= PHONE_CHECKS && Date.now() - lastLogged > COOLDOWN_MS) {
              lastLogged = Date.now();
              seen = 0;
              logRef.current("phone_detected", `phone in view (confidence ${Math.round(best * 100)}%)`);
            }
          } catch { /* skip this frame */ }
        }
        timer = setTimeout(tick, CHECK_EVERY_MS);
      };
      tick();
    }).catch((e) => {
      console.warn("[phonewatch] object detector unavailable:", e);
      if (!stopped) setStatus("unavailable");
    });

    return () => { stopped = true; clearTimeout(timer); };
  }, [active, getVideo]);

  return { status, phone };
}
