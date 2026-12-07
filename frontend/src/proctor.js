// Interview integrity monitoring. Browsers cannot block Alt+Tab or switching windows,
// so we detect it, warn the candidate and log it for the recruiter. Nothing is recorded or uploaded
// except these event entries.
import { useCallback, useEffect, useRef, useState } from "react";

// Master switch for integrity checks (monitoring, warnings, auto-end, full screen, camera required).
// Set to false to test without monitoring (e.g. when checking the final report).
export const INTEGRITY_ENABLED = true;

// Same numbers as the backend (Program.cs): 3 events flag the interview for review, 5 end it.
export const MAX_WARNINGS = 3;
export const TERMINATE_AFTER = 5;
const AWAY_GRACE_MS = 1500; // ignore very short focus blips (notifications, permission bubbles)

export const EVENT_LABELS = {
  switched_tab: "Switched to another tab",
  left_window: "Left the interview window",
  exited_fullscreen: "Exited full screen",
  paste_blocked: "Tried to paste text",
  copy_blocked: "Tried to copy text",
  camera_off: "Camera turned off",
  multiple_faces: "More than one person in view",
  no_face: "Candidate not visible on camera",
  face_mismatch: "A different person appears on camera",
  phone_detected: "Mobile phone in view"
};

export function useProctoring(active, getQuestionNo) {
  const [events, setEvents] = useState([]);
  const [warning, setWarning] = useState(null);
  const activeRef = useRef(active);
  const awayRef = useRef(null);
  const countRef = useRef(0);
  activeRef.current = active;

  const log = useCallback((type, detail = "") => {
    if (!activeRef.current) return;
    const e = { type, detail, question: getQuestionNo?.() || null, at: new Date().toISOString() };
    countRef.current += 1;
    setEvents((ev) => [...ev, e]);
    setWarning({ type, count: countRef.current });
  }, [getQuestionNo]);

  useEffect(() => {
    if (!active) return;

    const leave = (kind) => {
      if (!awayRef.current) awayRef.current = { kind, t: Date.now() };
      else if (kind === "switched_tab") awayRef.current.kind = kind; // a tab switch is more specific than a blur
    };
    const back = () => {
      const a = awayRef.current;
      awayRef.current = null;
      if (!a) return;
      const ms = Date.now() - a.t;
      if (ms >= AWAY_GRACE_MS) log(a.kind, `away ${Math.round(ms / 1000)}s`);
    };
    const onVisibility = () => (document.hidden ? leave("switched_tab") : back());
    const onBlur = () => leave("left_window");
    const onFocus = () => { if (!document.hidden) back(); };
    const onFullscreen = () => { if (!document.fullscreenElement) log("exited_fullscreen"); };
    const onPaste = (e) => { e.preventDefault(); log("paste_blocked"); };
    const onCopy = (e) => { e.preventDefault(); log("copy_blocked"); };
    const onContextMenu = (e) => e.preventDefault();

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("fullscreenchange", onFullscreen);
    document.addEventListener("paste", onPaste);
    document.addEventListener("copy", onCopy);
    document.addEventListener("cut", onCopy);
    document.addEventListener("contextmenu", onContextMenu);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("fullscreenchange", onFullscreen);
      document.removeEventListener("paste", onPaste);
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("cut", onCopy);
      document.removeEventListener("contextmenu", onContextMenu);
      awayRef.current = null;
    };
  }, [active, log]);

  return { events, log, warning, clearWarning: () => setWarning(null) };
}

export async function enterFullscreen() {
  try {
    if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
    return true;
  } catch {
    return false;
  }
}

export function exitFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

// Camera + mic permission in one prompt before the interview starts (so no permission bubble
// steals focus mid-interview). Video feeds the on-screen preview; audio only feeds the level meter.
// Nothing is recorded or uploaded.
export function useCamera(onCameraLost) {
  const streamRef = useRef(null);
  const lostRef = useRef(onCameraLost);
  const meterRef = useRef(null);
  const [on, setOn] = useState(false);
  const [error, setError] = useState("");
  const [level, setLevel] = useState(0);
  lostRef.current = onCameraLost;

  const stopMeter = useCallback(() => {
    if (!meterRef.current) return;
    clearInterval(meterRef.current.timer);
    meterRef.current.ctx.close().catch(() => {});
    meterRef.current = null;
    setLevel(0);
  }, []);

  const startMeter = useCallback((stream) => {
    try {
      if (!stream.getAudioTracks().length) return;
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const data = new Uint8Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (const v of data) sum += ((v - 128) / 128) ** 2;
        setLevel(Math.min(1, Math.sqrt(sum / data.length) * 4));
      }, 100);
      meterRef.current = { ctx, timer };
    } catch { /* meter is optional */ }
  }, []);

  const enable = useCallback(async () => {
    setError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240 }, audio: true });
      stream.getVideoTracks().forEach((t) => {
        t.onended = () => { setOn(false); lostRef.current?.(); };
      });
      streamRef.current = stream;
      startMeter(stream);
      setOn(true);
    } catch (e) {
      setError(e?.name === "NotAllowedError"
        ? "Camera/microphone permission was blocked. Click the camera icon in the address bar to allow it, then try again."
        : "Could not start the camera: " + (e?.message || e));
    }
  }, [startMeter]);

  const stop = useCallback(() => {
    stopMeter();
    streamRef.current?.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    streamRef.current = null;
    setOn(false);
  }, [stopMeter]);

  useEffect(() => stop, [stop]);

  // Callback ref for <video>: attaches the live stream to whichever preview is on screen.
  const elRef = useRef(null);
  const videoRef = useCallback((el) => {
    if (el) elRef.current = el;
    if (el && streamRef.current && el.srcObject !== streamRef.current) el.srcObject = streamRef.current;
  }, [on]); // eslint-disable-line react-hooks/exhaustive-deps

  // Current camera frame as a small JPEG data URL (null if the camera isn't showing).
  const snapshot = useCallback(() => {
    const v = elRef.current;
    if (!v || !v.videoWidth || !streamRef.current) return null;
    const c = document.createElement("canvas");
    c.width = 320;
    c.height = Math.round((v.videoHeight / v.videoWidth) * 320);
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.7);
  }, []);

  const getStream = useCallback(() => streamRef.current, []);
  const getVideo = useCallback(() => elRef.current, []);

  return { on, error, level, enable, stop, stopMeter, videoRef, snapshot, getStream, getVideo };
}
