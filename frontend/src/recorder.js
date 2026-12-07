// Records the interview (camera + mic) and uploads it to our backend every few seconds,
// so a closed tab still leaves the recording made so far.
import { useCallback, useRef, useState } from "react";
import { api } from "./api.js";

const CHUNK_MS = 5000;
const MIME_TYPES = ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm"];

export function useRecorder() {
  const recRef = useRef(null);
  const queueRef = useRef(Promise.resolve());
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState("");

  const start = useCallback((candidateId, stream) => {
    if (!candidateId || !stream || recRef.current || typeof MediaRecorder === "undefined") return false;
    const mimeType = MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    let rec;
    try {
      rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 300_000, audioBitsPerSecond: 32_000 });
    } catch (e) {
      setError("Recording is not supported in this browser: " + (e?.message || e));
      return false;
    }
    let first = true;
    rec.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      const isFirst = first;
      first = false;
      // Upload pieces strictly in order.
      queueRef.current = queueRef.current
        .then(() => api.uploadRecordingChunk(candidateId, e.data, isFirst))
        .catch((err) => setError(err.message));
    };
    rec.start(CHUNK_MS);
    recRef.current = rec;
    setRecording(true);
    return true;
  }, []);

  // Stops recording and resolves after the last piece is uploaded.
  const stop = useCallback(() => new Promise((resolve) => {
    const rec = recRef.current;
    recRef.current = null;
    if (!rec || rec.state === "inactive") { setRecording(false); resolve(); return; }
    rec.onstop = () => {
      setRecording(false);
      // ondataavailable for the final piece fires before onstop, so it is already queued.
      queueRef.current.finally(resolve);
    };
    rec.stop();
  }), []);

  return { recording, error, start, stop };
}
