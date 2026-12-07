import { useCallback, useEffect, useRef, useState } from "react";
import { api, chatReplyOf, chatSessionOf } from "../api.js";
import { speak, stopSpeaking, sttSupported, ttsSupported, useSpeechRecognition } from "../voice.js";
import { EVENT_LABELS, INTEGRITY_ENABLED, MAX_WARNINGS, TERMINATE_AFTER, enterFullscreen, exitFullscreen, useCamera, useProctoring } from "../proctor.js";
import { useRecorder } from "../recorder.js";
import { useFaceWatch } from "../facewatch.js";
import { useIdentityWatch } from "../faceid.js";
import { usePhoneWatch } from "../phonewatch.js";

const MARKER = /<!--INTERVIEW_COMPLETE ([\s\S]*?)-->/;
const REQUIRE_CAMERA = INTEGRITY_ENABLED;
const SNAPSHOT_EVERY_MS = 30000;

function splitMarker(reply) {
  const m = reply.match(MARKER);
  return { visible: reply.replace(MARKER, "").trim(), transcriptJson: m ? m[1] : null };
}

export default function Interview({ candidateId, identityEnrolled, candidateName, roleTitle, questionBank, resumeAnalysis, onIntegrity, onComplete, onTerminate }) {
  const sessionRef = useRef(null); // created by the API on the first message
  const [started, setStarted] = useState(false);
  const [consent, setConsent] = useState(false);
  const [msgs, setMsgs] = useState([]);
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [typed, setTyped] = useState("");
  const [voiceOn, setVoiceOn] = useState(sttSupported);
  const [err, setErr] = useState("");
  const [transcriptJson, setTranscriptJson] = useState(null);
  const [qNum, setQNum] = useState(0);
  const [followUp, setFollowUp] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const startAt = useRef(0);

  const stt = useSpeechRecognition();
  const lastAi = useRef("");
  const voiceRef = useRef(voiceOn);
  const doneRef = useRef(false);
  const endRef = useRef(null);
  const questionNo = useRef(0);
  voiceRef.current = voiceOn;

  const done = !!transcriptJson;
  const getQuestionNo = useCallback(() => questionNo.current, []);
  const proctor = useProctoring(INTEGRITY_ENABLED && started && !done, getQuestionNo);
  const camera = useCamera(() => proctor.log("camera_off"));
  const recorder = useRecorder();
  // Face check on the camera preview: 2+ people or no face -> integrity event (runs in the browser).
  const face = useFaceWatch(INTEGRITY_ENABLED && started && !done && camera.on, camera.getVideo, proctor.log);
  // Same person as the verified selfie? Checked every ~45 s; two misses in a row -> "face_mismatch" event.
  // Mobile phone in view (checked every ~1.5 s in the browser) -> "phone_detected" event.
  const phoneWatch = usePhoneWatch(INTEGRITY_ENABLED && started && !done && camera.on, camera.getVideo, proctor.log);
  useIdentityWatch(INTEGRITY_ENABLED && started && !done && camera.on && identityEnrolled, camera.getVideo, candidateId, proctor.log);

  const snap = camera.snapshot; // stable reference, so the 30 s timer isn't reset on every render
  const takeSnapshot = useCallback((reason) => {
    const img = snap();
    if (img && candidateId) api.saveSnapshot(candidateId, img, reason, questionNo.current).catch(() => {});
  }, [snap, candidateId]);

  // Snapshot every 30 s while the interview runs, and one at each integrity event.
  useEffect(() => {
    if (!started || done) return;
    const t = setInterval(() => takeSnapshot("periodic"), SNAPSHOT_EVERY_MS);
    return () => clearInterval(t);
  }, [started, done, takeSnapshot]);
  useEffect(() => {
    const last = proctor.events[proctor.events.length - 1];
    if (last && last.type !== "camera_off") takeSnapshot(last.type);
  }, [proctor.events.length]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [msgs, stt.text, busy]);
  useEffect(() => () => { stopSpeaking(); exitFullscreen(); }, []);
  useEffect(() => { onIntegrity?.(proctor.events); }, [proctor.events]); // eslint-disable-line react-hooks/exhaustive-deps

  // Submit once, after the closing message (or after 20 s if the speech never ends).
  const eventsRef = useRef([]);
  eventsRef.current = proctor.events;
  const submittedRef = useRef(false);
  // Integrity limit: end the interview automatically at TERMINATE_AFTER events.
  const msgsRef = useRef([]);
  msgsRef.current = msgs;
  useEffect(() => {
    if (proctor.events.length < TERMINATE_AFTER || submittedRef.current || doneRef.current) return;
    submittedRef.current = true;
    doneRef.current = true;
    cutSpeech();
    stt.stop();
    recorder.stop().finally(camera.stop);
    exitFullscreen();
    onTerminate?.(eventsRef.current, msgsRef.current);
  }, [proctor.events.length]); // eslint-disable-line react-hooks/exhaustive-deps

  function finish(tj) {
    if (submittedRef.current) return;
    submittedRef.current = true;
    stopSpeaking();
    onComplete(tj, eventsRef.current);
  }

  const total = Array.isArray(questionBank) ? questionBank.length : questionBank?.questions?.length || 6;

  // Interview timer
  useEffect(() => {
    if (!started || done) return;
    if (!startAt.current) startAt.current = Date.now();
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - startAt.current) / 1000)), 1000);
    return () => clearInterval(t);
  }, [started, done]);

  // If the browser cannot share the mic between the meter and speech-to-text, drop the meter.
  useEffect(() => { if (/audio-capture/.test(stt.error)) camera.stopMeter(); }, [stt.error]); // eslint-disable-line react-hooks/exhaustive-deps

  // Replies say "Question N: ..."; a reply without it (and not an error prompt) is a follow-up.
  const add = (role, text) => {
    if (role === "ai") {
      const m = text.match(/\bQuestion\s+(\d+)\b/i);
      if (m) { questionNo.current = Number(m[1]); setQNum(Number(m[1])); setFollowUp(false); }
      else if (questionNo.current && !/^sorry/i.test(text)) setFollowUp(true);
    }
    setMsgs((m) => [...m, { role, text }]);
  };

  // AI speaks, then the mic opens automatically for the answer.
  const speechId = useRef(0);
  function say(text) {
    lastAi.current = text;
    setSpeaking(true);
    const id = ++speechId.current;
    speak(text, () => {
      if (id !== speechId.current) return; // speech was cut short by Send/Repeat
      setSpeaking(false);
      if (voiceRef.current && !doneRef.current) stt.start();
    });
  }

  function cutSpeech() {
    speechId.current++;
    stopSpeaking();
    setSpeaking(false);
  }

  async function send(content, shownAs) {
    setErr("");
    if (shownAs) setMsgs((m) => [...m, { role: "me", text: shownAs }]);
    setBusy(true);
    try {
      const res = await api.interview(sessionRef.current, content);
      sessionRef.current = chatSessionOf(res) || sessionRef.current;
      const reply = chatReplyOf(res);
      if (!reply) throw new Error("Empty reply from the interview workflow.");
      const { visible, transcriptJson: tj } = splitMarker(reply);
      add("ai", visible);
      if (tj) {
        doneRef.current = true;
        setTranscriptJson(tj);
        lastAi.current = visible;
        speak(visible, () => finish(tj));
        setTimeout(() => finish(tj), 20000);
        takeSnapshot("end");
        recorder.stop().finally(camera.stop); // upload the last piece, then release the camera
        setTimeout(exitFullscreen, 300); // after monitoring has switched off
      } else {
        say(visible);
      }
    } catch (ex) {
      setErr(ex.message);
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    if (INTEGRITY_ENABLED) await enterFullscreen();
    if (!started) {
      recorder.start(candidateId, camera.getStream());
      setTimeout(() => takeSnapshot("start"), 1500);
    }
    setStarted(true);
    send(JSON.stringify({
      candidate_name: candidateName,
      role_title: roleTitle,
      question_bank: questionBank,
      resume_analysis: resumeAnalysis
    }));
  }

  function submitAnswer() {
    cutSpeech();
    const answer = voiceOn ? stt.stop() : typed.trim();
    if (!answer) {
      setErr("I didn't catch an answer. Please speak (or type) and try again.");
      if (voiceOn) stt.start();
      return;
    }
    setTyped("");
    send(answer, answer);
  }

  function repeat() {
    if (!lastAi.current) return;
    if (stt.listening) stt.stop();
    say(lastAi.current); // replayed locally - no model call
  }

  function toggleVoice() {
    if (voiceOn) { stt.stop(); setVoiceOn(false); }
    else { setVoiceOn(true); if (!busy && !speaking && started && !doneRef.current) stt.start(); }
  }

  const status = done ? "Interview complete" : busy ? "Thinking…" : speaking ? "🔊 Interviewer speaking…" : stt.listening ? "🎙 Listening — answer, then press Send" : started ? "Your turn" : "";
  const canStart = consent && (!REQUIRE_CAMERA || camera.on);

  if (!started) {
    return (
      <div className="card narrow">
        <h2>Voice interview{candidateName ? ` — ${candidateName}` : ""}</h2>
        <p>The AI interviewer will ask about <b>6 questions</b> based on your resume, the <b>{roleTitle || "role"}</b>, and public GitHub projects that match your resume.</p>
        <ul>
          <li>Questions are spoken aloud. Answer by voice; your words appear live on screen.</li>
          <li>Press <b>Send answer</b> when you finish each answer. Use <b>Repeat question</b> any time.</li>
          <li>The interview runs in <b>full screen</b>. Please stay on this window until it ends.</li>
        </ul>

        <div className="setup">
          <div className="setup-step">
            <h4>1. Camera &amp; microphone</h4>
            {camera.on ? (
              <div className="cam-setup">
                <video ref={camera.videoRef} autoPlay muted playsInline className="cam-preview large" />
                <span className="ok">✓ Camera and microphone ready</span>
              </div>
            ) : (
              <button className="btn" onClick={camera.enable}>📷 Enable camera &amp; microphone</button>
            )}
            {camera.error && <p className="error">{camera.error}</p>}
            <p className="muted small">The interview is recorded (camera and microphone) and photos are taken from your camera during it, for the recruiter to review.</p>
          </div>

          <div className="setup-step">
            <h4>2. Interview rules</h4>
            <label className="check">
              <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
              <span>I agree that this interview is <b>video recorded</b> and monitored: my camera and microphone are recorded, camera snapshots are taken, my camera must stay on with only me in view and no mobile phone in view, and switching tabs or windows, leaving full screen, and copy/paste are logged. After {MAX_WARNINGS} such events the interview is flagged for review, and after {TERMINATE_AFTER} it ends automatically. The recording is stored for the recruiter to review and is deleted when my application is deleted.</span>
            </label>
          </div>
        </div>

        {!ttsSupported && <p className="error">This browser can't speak. Questions will be shown as text.</p>}
        {!sttSupported && <p className="error">Voice input isn't supported here — use Edge or Chrome. You can still type.</p>}
        <button className="btn primary big" onClick={start} disabled={!canStart}>▶ Start interview</button>
      </div>
    );
  }

  return (
    <div className="card interview">
      <div className="card-head">
        <h2>Voice interview{candidateName ? ` — ${candidateName}` : ""}</h2>
        <div className="head-right">
          {!done && proctor.events.length > 0 && <span className="pill warn">⚠ {proctor.events.length} integrity event{proctor.events.length > 1 ? "s" : ""}</span>}
          <span className={"status" + (stt.listening ? " live" : "")}>{status}</span>
        </div>
      </div>

      <div className="progress-row">
        <div className="progress-label">
          {done ? <b>All {total} questions answered</b> : qNum ? <><b>Question {qNum} of {total}</b>{followUp && <span className="pill warn">Follow-up</span>}</> : <b>Starting…</b>}
        </div>
        <div className="progress-meta">
          {voiceOn && camera.on && !done && <MicMeter level={camera.level} active={stt.listening} />}
          <span className="timer">⏱ {fmtTime(elapsed)}</span>
        </div>
      </div>
      <div className="progress"><div className="progress-fill" style={{ width: `${Math.min(100, ((done ? total : Math.max(0, qNum - 1)) / total) * 100)}%` }} /></div>

      {!done && (
        <div className="cam-float">
          {camera.on
            ? <video ref={camera.videoRef} autoPlay muted playsInline className="cam-preview" />
            : <div className="cam-off">📷 Camera off<button className="btn small-btn" onClick={camera.enable}>Turn on</button></div>}
          {phoneWatch.phone && <span className="phone-chip">📱 Phone</span>}
          <span className="rec-dot">{recorder.recording ? "● REC" : "● Live"}</span>
          {face.status === "watching" && face.faces != null && (
            <span className={"face-chip" + (face.faces === 1 ? "" : " bad")}>
              {face.faces === 1 ? "✓ 1 person" : face.faces === 0 ? "No face" : `${face.faces} people`}
            </span>
          )}
        </div>
      )}

      <div className="chat">
        {msgs.map((m, i) => (
          <div key={i} className={"bubble " + m.role}>
            <div className="who">{m.role === "ai" ? "Interviewer" : "You"}</div>
            {m.text}
          </div>
        ))}
        {voiceOn && stt.listening && (
          <div className="bubble me draft">
            <div className="who">You (live)</div>
            {stt.text || <span className="muted">Listening…</span>}
          </div>
        )}
        {busy && <div className="bubble ai"><span className="spinner" /> …</div>}
        <div ref={endRef} />
      </div>

      {err && <p className="error">{err}</p>}
      {stt.error && <p className="error">{stt.error}</p>}
      {recorder.error && <p className="error small">{recorder.error}</p>}

      {!done && !msgs.length && !busy ? (
        <div className="controls">
          <button className="btn primary" onClick={start}>↻ Retry starting interview</button>
        </div>
      ) : !done ? (
        <div className="controls">
          {!voiceOn && (
            <textarea rows={3} value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Type your answer…" disabled={busy}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submitAnswer(); } }} />
          )}
          <div className="row">
            {voiceOn && !stt.listening && !busy && !speaking && (
              <button className="btn" onClick={() => stt.start()}>🎙 Start answering</button>
            )}
            <button className="btn primary" onClick={submitAnswer} disabled={busy}>Send answer</button>
            <button className="btn" onClick={repeat} disabled={busy || !lastAi.current}>🔁 Repeat question</button>
            {sttSupported && (
              <button className="btn ghost" onClick={toggleVoice} disabled={busy}>{voiceOn ? "⌨ Type instead" : "🎙 Use voice"}</button>
            )}
          </div>
        </div>
      ) : (
        <div className="controls">
          <button className="btn primary big" onClick={() => finish(transcriptJson)}>Submit interview →</button>
        </div>
      )}

      {proctor.warning && !done && (
        <div className="overlay">
          <div className="modal">
            <h3>⚠ {EVENT_LABELS[proctor.warning.type] || "Integrity event"}</h3>
            <p>This has been recorded and will be visible to the recruiter.</p>
            <p className={proctor.warning.count >= MAX_WARNINGS ? "error" : "muted"}>
              {proctor.warning.count >= MAX_WARNINGS
                ? <>Event {proctor.warning.count} of {TERMINATE_AFTER}. <b>Your interview is now flagged for review.</b> At {TERMINATE_AFTER} events it will end automatically.</>
                : <>Event {proctor.warning.count}. At {MAX_WARNINGS} events your interview is flagged for review; at {TERMINATE_AFTER} it ends automatically.</>}
            </p>
            <p className="small muted">Please stay in this window, keep full screen on, and keep your camera on until the interview ends.</p>
            <div className="row">
              {!document.fullscreenElement && (
                <button className="btn primary" onClick={async () => { await enterFullscreen(); proctor.clearWarning(); }}>Return to full screen</button>
              )}
              <button className="btn" onClick={proctor.clearWarning}>Continue interview</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// Five bars that light up with the microphone volume.
function MicMeter({ level, active }) {
  const bars = [0.08, 0.2, 0.35, 0.55, 0.75];
  return (
    <span className={"mic-meter" + (active ? " active" : "")} title={active ? "Microphone is picking up your voice" : "Microphone"}>
      🎙{bars.map((b, i) => <span key={i} className={"bar" + (level > b ? " lit" : "")} style={{ height: 6 + i * 3 }} />)}
    </span>
  );
}
