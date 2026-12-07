import { useState } from "react";
import { api, outputsOf } from "../api.js";
import { JOBS } from "../jobs.js";
import { SAMPLE_RESUME } from "../samples.js";

// Candidate side: pick an opening, apply, see a confirmation. The screening result
// (score, decision, ATS details) is saved for recruiters only.
export default function Apply() {
  const [jobId, setJobId] = useState(null);
  const [submitted, setSubmitted] = useState(null); // { name, role }
  const job = JOBS.find((j) => j.id === jobId);

  const backToOpenings = () => { setJobId(null); setSubmitted(null); };

  if (submitted) return <Submitted {...submitted} onBack={backToOpenings} />;
  if (!job) return <Openings onPick={setJobId} />;
  return <ApplyForm job={job} onBack={backToOpenings} onSubmitted={setSubmitted} />;
}

function Openings({ onPick }) {
  return (
    <>
      <div className="page-head">
        <h1>Open positions</h1>
        <p className="muted">Pick a role to apply. Shortlisted candidates take a short AI voice interview.</p>
      </div>
      <div className="jobs">
        {JOBS.map((j) => (
          <button key={j.id} className="card job" onClick={() => onPick(j.id)}>
            <div className="job-team">{j.team}</div>
            <h3>{j.title}</h3>
            <p className="muted">{j.summary}</p>
            <div className="tags">
              <span className="tag">📍 {j.location}</span>
              <span className="tag">🧭 {j.experience}</span>
            </div>
            <span className="job-cta">View & apply →</span>
          </button>
        ))}
      </div>
    </>
  );
}

function ApplyForm({ job, onBack, onSubmitted }) {
  const [email, setEmail] = useState("");
  const [resumeText, setResumeText] = useState("");
  const [github, setGithub] = useState("");
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function submit(e) {
    e.preventDefault();
    setErr("");
    if (!file && resumeText.trim().length < 200) {
      setErr("Upload your resume or paste at least 200 characters of resume text.");
      return;
    }
    const fd = new FormData();
    fd.append("candidate_email", email.trim());
    fd.append("role_title", job.title);
    fd.append("jd_text", job.jd_text);
    fd.append("resume_text", file ? "" : resumeText);
    if (file) fd.append("resume", file);

    setBusy(true);
    try {
      const intake = outputsOf(await api.apply(fd));

      // The resume couldn't be read - let the candidate fix it instead of filing a broken application.
      if (intake.decision === "invalid_input") {
        setErr(intake.error ? String(intake.error) : "We couldn't read your resume. Please check the file or paste the text.");
        return;
      }

      const id = crypto.randomUUID();
      await api.saveCandidate(id, {
        job_id: job.id,
        role_title: job.title,
        jd_text: job.jd_text,
        candidate_email: email.trim(),
        candidate_name: intake.candidate_name || "",
        github_url: github.trim(),
        stage: "screened",
        intake
      });
      onSubmitted({
        id,
        name: intake.candidate_name || "",
        role: job.title,
        shortlisted: ["shortlist", "borderline"].includes(intake.decision)
      });
    } catch (ex) {
      setErr("Sorry, something went wrong while submitting. Please try again. (" + ex.message + ")");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button className="btn link back" onClick={onBack}>← All openings</button>
      <div className="grid two">
        <div className="card">
          <div className="job-team">{job.team}</div>
          <h2>{job.title}</h2>
          <div className="tags">
            <span className="tag">📍 {job.location}</span>
            <span className="tag">🧭 {job.experience}</span>
          </div>
          <div className="jd">{job.jd_text}</div>
        </div>

        <form className="card" onSubmit={submit}>
          <div className="card-head">
            <h2>Apply for this role</h2>
            <button type="button" className="btn link" onClick={() => setResumeText(SAMPLE_RESUME)}>Fill sample resume</button>
          </div>
          <label>Your email
            <input type="email" required maxLength={200} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" />
          </label>
          <label>Resume file (pdf, doc, docx, rtf, txt — max 5 MB)
            <input type="file" accept=".pdf,.doc,.docx,.rtf,.txt" onChange={(e) => setFile(e.target.files?.[0] || null)} />
          </label>
          {!file && (
            <label>…or paste your resume
              <textarea rows={10} maxLength={20000} value={resumeText} onChange={(e) => setResumeText(e.target.value)} placeholder="Paste your resume…" />
            </label>
          )}
          <label>GitHub profile <span className="muted">(optional)</span>
            <input maxLength={200} value={github} onChange={(e) => setGithub(e.target.value)} placeholder="https://github.com/username" />
          </label>
          <p className="muted small">If you are shortlisted, some questions will be about resume projects that match a public GitHub repository.</p>
          <button className="btn primary" disabled={busy}>{busy ? "Submitting…" : "Submit application"}</button>
          {busy && <p className="muted"><span className="spinner" /> Submitting your application…</p>}
          {err && <p className="error">{err}</p>}
        </form>
      </div>
    </>
  );
}

// No score, decision label or ATS details - only the next step.
function Submitted({ id, name, role, shortlisted, onBack }) {
  const first = name.split(" ")[0];
  const link = `${window.location.origin}/?interview=${encodeURIComponent(id)}`;

  if (shortlisted) {
    return (
      <div className="card narrow center">
        <div className="big-icon">🎉</div>
        <h2>Congratulations{first ? `, ${first}` : ""}!</h2>
        <p>You've been shortlisted for <b>{role}</b>.</p>
        <p>The next step is a <b>short AI voice interview</b> (about 6 questions, 10–15 minutes). You'll need a quiet place, a camera and a microphone.</p>
        <button className="btn primary big" onClick={() => { window.location.href = link; }}>Start interview →</button>
        <p className="muted small">Not ready now? Save this personal link and come back later:<br /><a href={link}>{link}</a></p>
      </div>
    );
  }

  return (
    <div className="card narrow center">
      <div className="big-icon">✅</div>
      <h2>Thank you{first ? `, ${first}` : ""}!</h2>
      <p>Your application for <b>{role}</b> has been received.</p>
      <p>Our team will review your profile and contact you by email.</p>
      <button className="btn" onClick={onBack}>← Back to openings</button>
    </div>
  );
}

export function Flags({ flags }) {
  const list = Array.isArray(flags) ? flags : typeof flags === "string" && flags ? flags.split(/[,;]\s*/) : [];
  if (!list.length) return null;
  return (
    <div className="flags">
      {list.map((f, i) => <span key={i} className="flag">⚠ {String(f)}</span>)}
    </div>
  );
}
