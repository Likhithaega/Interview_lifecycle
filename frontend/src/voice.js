// Browser voice: speechSynthesis (AI talks) + SpeechRecognition (candidate talks). Runs in the browser.
import { useCallback, useEffect, useRef, useState } from "react";

const SR = typeof window !== "undefined" ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
export const sttSupported = !!SR;
export const ttsSupported = typeof window !== "undefined" && "speechSynthesis" in window;

function pickVoice() {
  const voices = window.speechSynthesis.getVoices();
  return (
    voices.find((v) => /en-(US|GB|IN)/i.test(v.lang) && /natural|online|aria|jenny|guy|neerja/i.test(v.name)) ||
    voices.find((v) => /^en/i.test(v.lang)) ||
    null
  );
}

if (ttsSupported) window.speechSynthesis.getVoices(); // warm up the voice list

export function speak(text, onEnd) {
  if (!ttsSupported || !text) { onEnd?.(); return; }
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-US";
  u.rate = 1;
  const v = pickVoice();
  if (v) u.voice = v;
  let ended = false;
  const finish = () => { if (!ended) { ended = true; onEnd?.(); } };
  u.onend = finish;
  u.onerror = finish;
  window.speechSynthesis.speak(u);
}

export function stopSpeaking() {
  if (ttsSupported) window.speechSynthesis.cancel();
}

export function useSpeechRecognition() {
  const recRef = useRef(null);
  const wantRef = useRef(false);
  const finalRef = useRef("");
  const interimRef = useRef("");
  const [listening, setListening] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState("");

  const begin = useCallback(() => {
    const r = new SR();
    r.lang = "en-US";
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript.trim();
        if (e.results[i].isFinal) finalRef.current = (finalRef.current + " " + t).trim();
        else interim += " " + t;
      }
      interimRef.current = interim.trim();
      setText((finalRef.current + " " + interimRef.current).trim());
    };
    r.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        wantRef.current = false;
        setError("Microphone permission denied. Allow the mic or type your answer.");
      } else if (e.error !== "no-speech" && e.error !== "aborted") {
        setError("Mic error: " + e.error);
      }
    };
    // The browser stops after silence - keep listening until the candidate presses Send.
    r.onend = () => {
      if (interimRef.current) {
        finalRef.current = (finalRef.current + " " + interimRef.current).trim();
        interimRef.current = "";
      }
      if (wantRef.current) {
        try { r.start(); } catch { setListening(false); }
      } else {
        setListening(false);
      }
    };
    recRef.current = r;
    r.start();
    setListening(true);
  }, []);

  const start = useCallback(() => {
    if (!sttSupported) return;
    finalRef.current = "";
    interimRef.current = "";
    setText("");
    setError("");
    wantRef.current = true;
    try { recRef.current?.abort(); } catch { /* ignore */ }
    begin();
  }, [begin]);

  // Stops listening and returns everything heard.
  const stop = useCallback(() => {
    wantRef.current = false;
    const heard = (finalRef.current + " " + interimRef.current).trim();
    try { recRef.current?.stop(); } catch { /* ignore */ }
    setListening(false);
    return heard;
  }, []);

  useEffect(() => () => { wantRef.current = false; try { recRef.current?.abort(); } catch { /* ignore */ } }, []);

  return { listening, text, error, start, stop };
}
