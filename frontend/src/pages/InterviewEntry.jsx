import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import Interview from "./Interview.jsx";
import IdentityCheck from "./IdentityCheck.jsx";

// Opened from the personal link a shortlisted candidate receives: /?interview=<id>
export default function InterviewEntry({ id }) {
  const [session, setSession] = useState(null);
  const [phase, setPhase] = useState("loading"); // loading | identity | interview | submitting | done | error
  const [message, setMessage] = useState("");
  const integrityTimer = useRef(null);

  async function load() {
    setPhase("loading");
    try {
      const s = await api.interviewSession(id);
      setSession(s);
      if (s.status === "ready") setPhase(s.identity?.enrolled ? "interview" : "identity");
      else { setMessage(s.message || ""); setPhase(s.status); }
    } catch {
      setMessage("We couldn't load your interview. Please check your connection and try again.");
      setPhase("error");
    }
  }
  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Save integrity events as they happen (debounced), so they survive a closed tab.
  function onIntegrity(events) {
    if (!events.length) return;
    clearTimeout(integrityTimer.current);
    integrityTimer.current = setTimeout(() => api.saveIntegrity(id, events).catch(() => {}), 1000);
  }

  async function onComplete(transcriptJson, events) {
    clearTimeout(integrityTimer.current);
    setPhase("submitting");
    try {
      await api.completeInterview(id, transcriptJson, events);
      setPhase("done");
    } catch (ex) {
      setMessage("Your interview couldn't be submitted: " + ex.message);
      setPhase("submit_failed");
      setSession((s) => ({ ...s, pending: { transcriptJson, events } }));
    }
  }

  async function onTerminate(events, msgs) {
    clearTimeout(integrityTimer.current);
    setPhase("submitting");
    const chat = msgs.map((m) => ({ role: m.role, text: m.text }));
    try { await api.terminateInterview(id, events, chat); } catch { /* recruiter still sees the events saved so far */ }
    setPhase("terminated");
  }

  const role = session?.role_title;

  if (phase === "loading") return <Notice icon="⏳" title="Preparing your interview…" text="This can take up to a minute the first time while we prepare questions based on your application." spinner />;
  if (phase === "not_found") return <Notice icon="🔗" title="This interview link isn't valid" text="Please check the link in your email, or contact the recruiter." />;
  if (phase === "not_invited") return <Notice icon="🔒" title="This interview isn't available" text={`This link is not active${role ? ` for ${role}` : ""}. If you think this is a mistake, please contact the recruiter.`} />;
  if (phase === "terminated") {
    return <Notice icon="⛔" title="Your interview has ended" text="The interview was ended because the interview rules were broken repeatedly (leaving the window, leaving full screen, copy/paste, turning the camera off or using a phone). The recruiter will review what happened and contact you by email." />;
  }
  if (phase === "completed" || phase === "done") {
    return <Notice icon="✅" title="Thank you — your interview is submitted" text={`Our hiring team will review your interview${role ? ` for ${role}` : ""} and contact you by email about the next steps. You can close this page.`} />;
  }
  if (phase === "submitting") return <Notice icon="📤" title="Submitting your interview…" text="Please don't close this page." spinner />;
  if (phase === "submit_failed") {
    return (
      <Notice icon="⚠️" title="Submission failed" text={message}>
        <button className="btn primary" onClick={() => onComplete(session.pending.transcriptJson, session.pending.events)}>Try again</button>
      </Notice>
    );
  }
  if (phase === "error") {
    return (
      <Notice icon="⚠️" title="Something went wrong" text={message}>
        <button className="btn primary" onClick={load}>Try again</button>
      </Notice>
    );
  }

  if (phase === "identity") {
    return (
      <IdentityCheck
        candidateId={id}
        candidateName={session.candidate_name || ""}
        identity={session.identity}
        onDone={(identity) => { setSession((s) => ({ ...s, identity })); setPhase("interview"); }}
      />
    );
  }

  return (
    <Interview
      candidateId={id}
      identityEnrolled={!!session.identity?.enrolled}
      candidateName={session.candidate_name || ""}
      roleTitle={session.role_title || ""}
      questionBank={session.question_bank}
      resumeAnalysis={session.resume_analysis}
      onIntegrity={onIntegrity}
      onComplete={onComplete}
      onTerminate={onTerminate}
    />
  );
}

function Notice({ icon, title, text, spinner, children }) {
  return (
    <div className="card narrow center">
      <div className="big-icon">{spinner ? <span className="spinner big" /> : icon}</div>
      <h2>{title}</h2>
      {text && <p>{text}</p>}
      {children}
    </div>
  );
}
