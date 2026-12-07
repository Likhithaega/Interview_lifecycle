import { useEffect, useMemo, useState } from "react";
import { api, parseMaybe } from "../api.js";
import { Flags } from "./Apply.jsx";
import { ReportView, normalize, recTone } from "./Report.jsx";
import { EVENT_LABELS, MAX_WARNINGS } from "../proctor.js";

const STAGES = {
  screened: "Screened",
  interview_pending: "Interview pending",
  interviewed: "Interviewed",
  report_ready: "Report ready",
  terminated: "Terminated (integrity)"
};

export const RECRUITER_DECISIONS = {
  "": "No decision yet",
  approve_reject: "Rejection approved",
  invite_interview: "Override: invite to interview",
  advance: "Advance to next round",
  hire: "Hire",
  on_hold: "On hold",
  rejected_after_interview: "Rejected after interview"
};

// Pre-set filters for recruiter work queues.
const QUEUES = {
  all: { label: "All candidates", test: () => true },
  rejected: { label: "Rejected — needs manual check", test: (r) => r.intake?.decision === "reject" && !r.recruiter_decision },
  review: { label: "Flagged for review", test: (r) => r.stage === "terminated" || (r.report && normalize(r.report).status === "needs_review") || r.intake?.decision === "needs_review" || (r.integrity || []).length >= MAX_WARNINGS },
  awaiting: { label: "Report ready — awaiting decision", test: (r) => r.report && !r.recruiter_decision },
  decided: { label: "Decided", test: (r) => !!r.recruiter_decision }
};

export default function Dashboard() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [role, setRole] = useState("");
  const [search, setSearch] = useState("");
  const [decision, setDecision] = useState("");
  const [queue, setQueue] = useState("all");
  const [selectedId, setSelectedId] = useState(null);

  async function load() {
    setLoading(true);
    setErr("");
    try { setRows(await api.listCandidates()); }
    catch (ex) { setErr(ex.message); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  const roles = useMemo(() => [...new Set(rows.map((r) => r.role_title).filter(Boolean))].sort(), [rows]);
  const shown = rows.filter((r) =>
    QUEUES[queue].test(r) &&
    (!role || r.role_title === role) &&
    (!decision || r.intake?.decision === decision) &&
    (!search || `${r.candidate_name} ${r.candidate_email}`.toLowerCase().includes(search.toLowerCase())));

  const selected = rows.find((r) => r.id === selectedId);
  if (selected) return <CandidateDetail c={selected} onBack={() => { setSelectedId(null); load(); }} onDeleted={() => { setSelectedId(null); load(); }} onSaved={(rec) => setRows((rs) => rs.map((r) => (r.id === rec.id ? rec : r)))} />;

  const count = (fn) => rows.filter(fn).length;

  return (
    <>
      <div className="page-head row-between">
        <div>
          <h1>Recruiter dashboard</h1>
          <p className="muted">Every application, interview and AI report in one place.</p>
        </div>
        <button className="btn" onClick={load} disabled={loading}>↻ Refresh</button>
      </div>

      <div className="kpis">
        <div className="kpi"><div className="kpi-label">Applications</div><div className="kpi-value">{rows.length}</div></div>
        <div className="kpi good"><div className="kpi-label">Shortlisted</div><div className="kpi-value">{count((r) => r.intake?.decision === "shortlist")}</div></div>
        <div className="kpi"><div className="kpi-label">Interviewed</div><div className="kpi-value">{count((r) => r.transcript)}</div></div>
        <div className="kpi warn"><div className="kpi-label">Needs review</div><div className="kpi-value">{count((r) => r.report && normalize(r.report).status === "needs_review")}</div></div>
        <div className="kpi bad"><div className="kpi-label">Rejected (to check)</div><div className="kpi-value">{count(QUEUES.rejected.test)}</div></div>
        <div className="kpi bad"><div className="kpi-label">Integrity flags</div><div className="kpi-value">{count((r) => (r.integrity || []).length >= MAX_WARNINGS)}</div></div>
      </div>

      <div className="card">
        <div className="queues">
          {Object.entries(QUEUES).map(([k, q]) => (
            <button key={k} className={"queue" + (queue === k ? " active" : "")} onClick={() => setQueue(k)}>
              {q.label} <span className="queue-count">{count(q.test)}</span>
            </button>
          ))}
        </div>
        <div className="filters">
          <select value={decision} onChange={(e) => setDecision(e.target.value)}>
            <option value="">All screening decisions</option>
            <option value="shortlist">Shortlist</option>
            <option value="borderline">Borderline</option>
            <option value="reject">Reject</option>
            <option value="needs_review">Needs review</option>
            <option value="invalid_input">Invalid input</option>
          </select>
          <select value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">All roles</option>
            {roles.map((r) => <option key={r}>{r}</option>)}
          </select>
          <input placeholder="Search name or email…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>

        {err && <p className="error">{err}</p>}
        {loading ? <p className="muted"><span className="spinner" /> Loading…</p> : !shown.length ? (
          <p className="muted">{rows.length ? "No candidates match these filters." : "No candidates yet. Applications appear here after screening."}</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Candidate</th><th>Role</th><th>ATS</th><th>Screening</th><th>Stage</th>
                  <th>Interview</th><th>Identity</th><th>Integrity</th><th>Recommendation</th><th>Status</th><th>Recruiter</th><th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const rep = r.report ? normalize(r.report) : null;
                  return (
                    <tr key={r.id} onClick={() => setSelectedId(r.id)}>
                      <td><b>{r.candidate_name || "—"}</b><div className="muted small">{r.candidate_email}</div></td>
                      <td>{r.role_title}</td>
                      <td>{r.intake?.score ?? "—"}</td>
                      <td><span className={"pill " + decisionTone(r.intake?.decision)}>{r.intake?.decision || "—"}</span></td>
                      <td>{STAGES[r.stage] || r.stage || "—"}</td>
                      <td>{rep?.average_score != null ? `${rep.average_score} / 5` : "—"}</td>
                      <td><IdentityPill c={r} /></td>
                      <td><IntegrityPill c={r} /></td>
                      <td>{r.stage === "terminated" ? <span className="pill bad">Terminated</span> : rep ? <span className={"pill " + recTone(rep.recommendation)}>{rep.recommendation || "—"}</span> : "—"}</td>
                      <td>{rep ? <span className={"pill " + (rep.status === "ok" ? "good" : "warn")}>{rep.status.replace(/_/g, " ")}</span> : "—"}</td>
                      <td>{r.recruiter_decision ? <span className="pill">{RECRUITER_DECISIONS[r.recruiter_decision] || r.recruiter_decision}</span> : <span className="muted small">—</span>}</td>
                      <td className="muted small">{fmtDate(r.updated_at)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}

function QuestionSources({ sources, githubUrl }) {
  const github = sources?.github;
  const repos = github?.repos || [];
  if (!github && !githubUrl) return null;
  return (
    <div className="source-notes">
      <h4>GitHub</h4>
      <p className="muted small">Interview questions use resume projects that match a public repository.</p>
      <p><b>Profile:</b> {github?.profile_url || githubUrl || "not provided"}{github?.error ? ` — ${github.error}` : ""}</p>
      {repos.length > 0 && (
        <ul>
          {repos.map((repo) => (
            <li key={repo.name}><a href={repo.url} target="_blank" rel="noreferrer">{repo.name}</a>{repo.language ? ` · ${repo.language}` : ""}{repo.description ? ` — ${repo.description}` : ""}</li>
          ))}
        </ul>
      )}
      {github && !github.error && repos.length === 0 && <p className="muted small">No resume project matched a public repository.</p>}
    </div>
  );
}

function CandidateDetail({ c, onBack, onDeleted, onSaved }) {
  const [rd, setRd] = useState(c.recruiter_decision || "");
  const [notes, setNotes] = useState(c.recruiter_notes || "");
  const [by, setBy] = useState(c.recruiter_by || "");
  const [saveMsg, setSaveMsg] = useState("");
  const [reportBusy, setReportBusy] = useState(false);
  async function regenerate() {
    setReportBusy(true);
    try { onSaved(await api.generateReport(c.id)); }
    catch (ex) { alert("Report failed: " + ex.message); }
    finally { setReportBusy(false); }
  }

  async function saveDecision() {
    setSaveMsg("");
    const patch = { recruiter_decision: rd, recruiter_notes: notes.trim(), recruiter_by: by.trim(), recruiter_decided_at: new Date().toISOString() };
    try {
      await api.saveCandidate(c.id, patch);
      onSaved({ ...c, ...patch });
      setSaveMsg("Saved ✓");
    } catch (ex) {
      setSaveMsg(ex.message);
    }
  }

  const [tab, setTab] = useState(c.report ? "report" : c.transcript ? "interview" : "screening");
  const transcript = transcriptEntries(c.transcript);

  async function remove() {
    if (!confirm(`Delete ${c.candidate_name || "this candidate"}? This removes their data from the dashboard.`)) return;
    await api.deleteCandidate(c.id);
    onDeleted();
  }

  return (
    <>
      <div className="row-between">
        <button className="btn link back" onClick={onBack}>← All candidates</button>
        <button className="btn ghost danger" onClick={remove}>Delete candidate</button>
      </div>
      <div className="card">
        <div className="job-team">{c.role_title}</div>
        <h2>{c.candidate_name || "Candidate"}</h2>
        <p className="muted">{c.candidate_email} · Applied {fmtDate(c.created_at)} · {STAGES[c.stage] || c.stage}</p>

        <InterviewLink c={c} />

        <div className="decision-box">
          <h4>Recruiter decision</h4>
          {c.intake?.decision === "reject" && !c.recruiter_decision && (
            <p className="error small">The AI screening rejected this candidate. No rejection email has been sent — a human must check and decide.</p>
          )}
          <div className="decision-row">
            <select value={rd} onChange={(e) => setRd(e.target.value)}>
              {Object.entries(RECRUITER_DECISIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <input placeholder="Your name" value={by} onChange={(e) => setBy(e.target.value)} maxLength={80} />
          </div>
          <textarea rows={2} placeholder="Notes (why, next steps…)" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} />
          <div className="row">
            <button className="btn primary" onClick={saveDecision}>Save decision</button>
            {saveMsg && <span className="muted small">{saveMsg}</span>}
            {c.recruiter_decided_at && <span className="muted small">Last decided {fmtDate(c.recruiter_decided_at)}{c.recruiter_by ? ` by ${c.recruiter_by}` : ""}</span>}
          </div>
        </div>

        <div className="tabs">
          {["screening", "identity", "interview", "integrity", "recording", "report"].map((t) => (
            <button key={t} className={"tab" + (tab === t ? " active" : "")} onClick={() => setTab(t)}>
              {t === "screening" ? "Screening" : t === "identity" ? "Identity" : t === "interview" ? `Interview (${transcript.length})` : t === "integrity" ? `Integrity (${(c.integrity || []).length})` : t === "recording" ? "Recording" : "Report"}
            </button>
          ))}
        </div>
      </div>

      {tab === "screening" && (
        <div className="card">
          <div className="kpis">
            <div className={"kpi " + decisionTone(c.intake?.decision)}><div className="kpi-label">Decision</div><div className="kpi-value">{c.intake?.decision || "—"}</div></div>
            <div className="kpi"><div className="kpi-label">ATS score</div><div className="kpi-value">{c.intake?.score ?? "—"}</div></div>
            <div className="kpi"><div className="kpi-label">Email sent</div><div className="kpi-value">{String(c.intake?.email_sent ?? "—")}</div></div>
          </div>
          <Flags flags={c.intake?.flags} />
          <QuestionSources sources={c.analysis?.external_sources} githubUrl={c.github_url} />
          {c.intake?.ats && <details open><summary>ATS details</summary><pre>{JSON.stringify(c.intake.ats, null, 2)}</pre></details>}
        </div>
      )}

      {tab === "identity" && <IdentityReview c={c} onSaved={onSaved} />}

      {tab === "interview" && (
        <div className="card">
          {c.stage === "terminated" && (c.partial_chat || []).length > 0 && (
            <div className="qa-list">
              <p className="error small">Interview ended early (integrity limit). Conversation up to that point — not scored:</p>
              {c.partial_chat.map((m, i) => (
                <div key={i} className={"bubble " + (m.role === "ai" ? "ai" : "me")}>
                  <div className="who">{m.role === "ai" ? "Interviewer" : "Candidate"}</div>{m.text}
                </div>
              ))}
            </div>
          )}
          {c.stage === "terminated" ? null : !transcript.length ? <p className="muted">No interview yet.</p> : (
            <div className="qa-list">
              {transcript.map((e, i) => (
                <div key={i} className="qa">
                  <div className="qa-head">
                    <span className="tag">{e.question_type || "question"}</span>
                    {e.source && <span className="tag">{e.source}</span>}
                    <span className={"score s" + Math.round(Number(e.score) || 0)}>{Number(e.score) > 0 ? `${e.score} / 5` : "not scored"}</span>
                  </div>
                  <p><b>Q{i + 1}.</b> {e.question}</p>
                  <p className="answer">“{e.answer}”</p>
                  {e.followed_up && e.follow_up_question && <p className="muted small">Follow-up asked: {e.follow_up_question}</p>}
                  {e.justification && <p className="small"><b>Why this score:</b> {e.justification}</p>}
                  {e.contradicts_resume && <p className="error small">⚠ Answer may contradict the resume</p>}
                  <Flags flags={[...(e.flags || []), ...(e.needs_review ? ["needs human review"] : [])]} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "integrity" && (
        <div className="card">
          {!c.transcript && !(c.integrity || []).length ? <p className="muted">No interview yet.</p> : !(c.integrity || []).length ? (
            <p className="ok">✓ No integrity events. The candidate stayed in full screen with the camera on.</p>
          ) : (
            <>
              <p className={(c.integrity.length >= MAX_WARNINGS ? "error" : "muted")}>
                {c.integrity.length} event{c.integrity.length > 1 ? "s" : ""} logged{c.integrity.length >= MAX_WARNINGS ? " — flagged for review" : ""}. These do not change the AI score; please review them in context.
              </p>
              <table className="table">
                <thead><tr><th>Time</th><th>Question</th><th>Event</th><th>Detail</th></tr></thead>
                <tbody>
                  {c.integrity.map((e, i) => (
                    <tr key={i} className="no-click">
                      <td className="small">{new Date(e.at).toLocaleTimeString()}</td>
                      <td>{e.question ? `Q${e.question}` : "—"}</td>
                      <td>{EVENT_LABELS[e.type] || e.type}</td>
                      <td className="muted small">{e.detail || ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}

      {tab === "recording" && <Recording id={c.id} />}

      {tab === "report" && (c.report
        ? <ReportView out={c.report} onRegenerate={c.transcript ? () => regenerate() : null} />
        : <div className="card">
            {!c.transcript ? <p className="muted">No report yet — the candidate hasn't done the interview.</p> : (
              <>
                <p className="muted">{c.report_error ? "The report could not be generated: " + c.report_error : "The report is being generated in the background. Refresh in a minute, or generate it now."}</p>
                <button className="btn primary" onClick={regenerate} disabled={reportBusy}>{reportBusy ? "Generating…" : "Generate report"}</button>
              </>
            )}
          </div>)}
    </>
  );
}

const SNAP_LABELS = { periodic: "Every 30 s", start: "Interview start", end: "Interview end" };

// Interview video + camera snapshots stored on our backend.
function Recording({ id }) {
  const [snaps, setSnaps] = useState(null);
  const [videoOk, setVideoOk] = useState(true);
  const [open, setOpen] = useState(null);

  useEffect(() => { api.listSnapshots(id).then(setSnaps).catch(() => setSnaps([])); }, [id]);

  return (
    <div className="grid">
      <div className="card">
        <h3>Interview recording</h3>
        {videoOk ? (
          <video className="recording" controls preload="metadata" src={api.recordingUrl(id)} onError={() => setVideoOk(false)} />
        ) : (
          <p className="muted">No recording for this candidate (the interview hasn't happened, or the browser couldn't record).</p>
        )}
      </div>

      <div className="card">
        <h3>Camera snapshots {snaps ? `(${snaps.length})` : ""}</h3>
        {!snaps ? <p className="muted"><span className="spinner" /> Loading…</p> : !snaps.length ? <p className="muted">No snapshots.</p> : (
          <div className="snaps">
            {snaps.map((p) => {
              const flagged = !SNAP_LABELS[p.reason];
              return (
                <button key={p.name} className={"snap" + (flagged ? " flagged" : "")} onClick={() => setOpen(p)}>
                  <img src={p.url} alt={`Snapshot at ${new Date(p.at).toLocaleTimeString()}`} loading="lazy" />
                  <span className="snap-cap">
                    {new Date(p.at).toLocaleTimeString()}{p.question ? ` · Q${p.question}` : ""}
                    <br />{SNAP_LABELS[p.reason] || "⚠ " + (EVENT_LABELS[p.reason] || p.reason)}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {open && (
        <div className="overlay" onClick={() => setOpen(null)}>
          <div className="modal snap-modal">
            <img src={open.url} alt="Snapshot" />
            <p className="small muted">{new Date(open.at).toLocaleString()} · {SNAP_LABELS[open.reason] || EVENT_LABELS[open.reason] || open.reason}</p>
          </div>
        </div>
      )}
    </div>
  );
}

// Personal interview link for shortlisted/borderline candidates (or ones the recruiter invited).
function InterviewLink({ c }) {
  const [copied, setCopied] = useState(false);
  const invited = ["shortlist", "borderline"].includes(c.intake?.decision) || c.recruiter_decision === "invite_interview";
  const url = `${window.location.origin}/?interview=${encodeURIComponent(c.id)}`;

  if (c.stage === "terminated") return <p className="error small">⛔ Interview ended automatically after {(c.integrity || []).length} integrity events{c.interviewed_at ? ` on ${fmtDate(c.interviewed_at)}` : ""}. No AI report was generated — review the Integrity and Recording tabs.</p>;
  if (c.transcript) return <p className="ok small">✓ Interview completed{c.interviewed_at ? ` on ${fmtDate(c.interviewed_at)}` : ""}.</p>;
  if (!invited) return <p className="muted small">🔒 No interview link — not shortlisted. Choose "Override: invite to interview" below and save to create one.</p>;

  async function copy() {
    try { await navigator.clipboard.writeText(url); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { window.prompt("Copy the interview link:", url); }
  }

  return (
    <div className="link-box">
      <h4>Interview link</h4>
      <p className="muted small">Send this personal link to the candidate. It works once, only for this candidate.</p>
      <div className="link-row">
        <input readOnly value={url} onFocus={(e) => e.target.select()} />
        <button className="btn primary" onClick={copy}>{copied ? "Copied ✓" : "Copy link"}</button>
      </div>
    </div>
  );
}

function IntegrityPill({ c }) {
  const n = (c.integrity || []).length;
  if (c.stage === "terminated") return <span className="pill bad">Terminated · {n} events</span>;
  if (!c.transcript && !n) return "—";
  if (!n) return <span className="pill good">Clean</span>;
  return <span className={"pill " + (n >= MAX_WARNINGS ? "bad" : "warn")}>{n} event{n > 1 ? "s" : ""}</span>;
}

function transcriptEntries(t) {
  const v = parseMaybe(t);
  const list = Array.isArray(v) ? v : Array.isArray(v?.transcript) ? v.transcript : [];
  return list.filter((e) => e && typeof e === "object");
}

function decisionTone(d) {
  return d === "shortlist" ? "good" : d === "reject" ? "bad" : "warn";
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return isNaN(d) ? "—" : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

// Identity check: ID photo vs live selfie, match scores, and the recruiter's final decision.
const ID_STATUS = {
  verified: ["good", "Auto-verified"],
  review: ["warn", "Needs review"]
};

function identityState(c) {
  const idn = c.identity || {};
  if (idn.recruiter_decision === "confirmed") return ["good", "Confirmed"];
  if (idn.recruiter_decision === "rejected") return ["bad", "Rejected"];
  if (idn.enrolled) {
    if (idn.status === "verified" && (idn.live_mismatches || 0) >= 2) return ["warn", "Face changed"];
    return ID_STATUS[idn.status] || ["", idn.status];
  }
  if (idn.email_verified) return ["", "Email only"];
  return ["", "—"];
}

function IdentityPill({ c }) {
  const [tone, label] = identityState(c);
  return label === "—" ? <span className="muted small">—</span> : <span className={"pill " + tone}>{label}</span>;
}

function IdentityReview({ c, onSaved }) {
  const idn = c.identity || {};
  const [note, setNote] = useState(idn.recruiter_note || "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [tone, label] = identityState(c);
  const v = idn.captured_at || ""; // cache-buster for re-captured photos

  async function decide(decision) {
    setBusy(true); setMsg("");
    try { onSaved(await api.reviewIdentity(c.id, decision, note.trim())); setMsg("Saved ✓"); }
    catch (ex) { setMsg(ex.message); }
    finally { setBusy(false); }
  }

  if (!idn.email_verified && !idn.enrolled) {
    return <div className="card"><p className="muted">The candidate hasn't started the identity check yet. It runs when they open their interview link.</p></div>;
  }

  return (
    <div className="card">
      <div className="kpis">
        <div className={"kpi " + tone}><div className="kpi-label">Identity</div><div className="kpi-value">{label}</div></div>
        <div className="kpi"><div className="kpi-label">Email code</div><div className="kpi-value">{idn.email_verified ? "✓ Verified" : "Not verified"}</div></div>
        <div className="kpi"><div className="kpi-label">Liveness</div><div className="kpi-value">{idn.enroll_attempts ? (idn.liveness ? "✓ Passed" : "Failed") : "—"}</div></div>
        <div className={"kpi " + (idn.id_distance == null ? "" : idn.id_distance <= 0.6 ? "good" : "bad")}>
          <div className="kpi-label">ID vs selfie</div>
          <div className="kpi-value">{idn.id_distance == null ? "—" : matchPct(idn.id_distance)}</div>
        </div>
        <div className={"kpi " + ((idn.live_mismatches || 0) >= 2 ? "bad" : "")}>
          <div className="kpi-label">Live checks</div>
          <div className="kpi-value">{idn.live_checks ? `${idn.live_checks - (idn.live_mismatches || 0)} / ${idn.live_checks} match` : "—"}</div>
        </div>
      </div>

      {idn.status_reason && <p className="error small">Automatic check: {idn.status_reason}</p>}
      <p className="muted small">
        {idn.id_type ? `${idn.id_type} · ` : ""}{idn.enroll_attempts ? `${idn.enroll_attempts} attempt${idn.enroll_attempts > 1 ? "s" : ""}` : ""}
        {idn.captured_at ? ` · captured ${fmtDate(idn.captured_at)}` : ""}
        {idn.live_max_distance != null ? ` · lowest live match ${matchPct(idn.live_max_distance)}` : ""}
      </p>

      {idn.enroll_attempts > 0 && (
        <div className="idv-compare">
          <figure><img src={`${api.identityPhotoUrl(c.id, "id.jpg")}?v=${encodeURIComponent(v)}`} alt="ID photo" /><figcaption>Government ID</figcaption></figure>
          <figure><img src={`${api.identityPhotoUrl(c.id, "selfie.jpg")}?v=${encodeURIComponent(v)}`} alt="Live selfie" /><figcaption>Live selfie</figcaption></figure>
        </div>
      )}
      <p className="muted small">Compare the photos with the interview snapshots on the Recording tab. Face matching can be wrong (lighting, glasses, old ID photos), so the final decision is yours.</p>

      <div className="decision-box">
        <h4>Is this the right person?</h4>
        <textarea rows={2} placeholder="Note (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
        <div className="row">
          <button className="btn primary" onClick={() => decide("confirmed")} disabled={busy}>✓ Confirm identity</button>
          <button className="btn danger" onClick={() => decide("rejected")} disabled={busy}>✗ Not the same person</button>
          {idn.recruiter_decision && <button className="btn ghost" onClick={() => decide(null)} disabled={busy}>Clear</button>}
          {msg && <span className="muted small">{msg}</span>}
          {idn.reviewed_at && <span className="muted small">Decided {fmtDate(idn.reviewed_at)}</span>}
        </div>
      </div>
    </div>
  );
}

// Descriptor distance -> rough similarity for display (0 = identical; 0.6 distance = match limit).
function matchPct(d) {
  return `${Math.max(0, Math.round((1 - d) * 100))}% similar`;
}
