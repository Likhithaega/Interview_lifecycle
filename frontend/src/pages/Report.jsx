import { parseMaybe } from "../api.js";
import { Flags } from "./Apply.jsx";

// Report content - shown on the recruiter dashboard.
export function ReportView({ out, title, onRegenerate }) {
  const { report, recommendation, average_score, status } = normalize(out);
  const tone = recTone(recommendation);

  return (
    <div className="grid">
      <div className="card">
        {title && <h2>{title}</h2>}
        <div className="kpis">
          <div className={"kpi " + tone}><div className="kpi-label">Recommendation</div><div className="kpi-value">{recommendation || "—"}</div></div>
          <div className="kpi"><div className="kpi-label">Average score</div><div className="kpi-value">{average_score ?? "—"} / 5</div></div>
          <div className={"kpi " + (status === "ok" ? "good" : "warn")}><div className="kpi-label">Status</div><div className="kpi-value">{(status || "—").replace(/_/g, " ")}</div></div>
        </div>
        {status === "needs_review" && <p className="error">Guardrails flagged this report — a human must review before any decision.</p>}
        <Flags flags={report.guardrail_flags} />
        {onRegenerate && <button className="btn ghost" onClick={onRegenerate}>↻ Regenerate report</button>}
      </div>

      <div className="card">
        <h3>Report</h3>
        <Value value={withoutKeys(report, ["guardrail_flags"])} />
      </div>

      {FAIRNESS_CHECK_ENABLED && out.fairness && (
        <div className="card">
          <h3>Fairness audit</h3>
          <Value value={out.fairness} />
        </div>
      )}

      <details className="card">
        <summary>Raw output</summary>
        <pre>{JSON.stringify(out, null, 2)}</pre>
      </details>
    </div>
  );
}

export function recTone(rec) {
  return /strong|^yes/i.test(rec || "") ? "good" : /^no/i.test(rec || "") ? "bad" : "warn";
}

// Fairness audit. TEMPORARILY OFF: its flag no longer forces
// "Needs review" and the Fairness audit section is hidden. Set to true to turn it back on.
export const FAIRNESS_CHECK_ENABLED = false;
const FAIRNESS_FLAG = "fairness_audit_issues";

// The Report Writer tool returns {text: "<json>", usage: ...}. If the workflow's Final script
// didn't unwrap it, do it here and flag that the server-side guardrails did not run.
export function normalize(out) {
  let report = out?.report;
  if (report && typeof report === "object" && typeof report.text === "string" && "usage" in report) {
    report = parseMaybe(report.text);
  }
  report = parseMaybe(report);
  if (!report || typeof report !== "object") report = { summary: report };

  const finalRan = out?.status != null;
  let flags = Array.isArray(report.guardrail_flags) ? [...report.guardrail_flags] : [];
  if (!finalRan) flags.push("guardrails_did_not_run");

  let status = finalRan ? out.status : "needs_review";
  if (!FAIRNESS_CHECK_ENABLED && flags.includes(FAIRNESS_FLAG)) {
    flags = flags.filter((f) => f !== FAIRNESS_FLAG);
    if (status === "needs_review" && flags.length === 0) status = "ok"; // fairness was the only reason
  }

  return {
    report: { ...report, guardrail_flags: flags },
    recommendation: out?.recommendation ?? report.overall_recommendation ?? report.recommendation,
    average_score: out?.average_score ?? report.average_score,
    status
  };
}

function withoutKeys(obj, keys) {
  const o = { ...obj };
  keys.forEach((k) => delete o[k]);
  return o;
}

const pretty = (k) => k.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());

// Renders any JSON nicely: objects as sections, string lists as bullets, object lists as cards.
export function Value({ value, depth = 0 }) {
  if (value == null || value === "") return <span className="muted">—</span>;
  if (typeof value !== "object") return <span>{String(value)}</span>;
  if (Array.isArray(value)) {
    if (!value.length) return <span className="muted">None</span>;
    if (value.every((v) => typeof v !== "object")) return <ul>{value.map((v, i) => <li key={i}>{String(v)}</li>)}</ul>;
    return <div className="items">{value.map((v, i) => <div key={i} className="item"><Value value={v} depth={depth + 1} /></div>)}</div>;
  }
  return (
    <div className={depth ? "kv" : "sections"}>
      {Object.entries(value).map(([k, v]) => (
        <div key={k} className={depth ? "kv-row" : "section"}>
          {depth ? <b>{pretty(k)}: </b> : <h4>{pretty(k)}</h4>}
          <Value value={v} depth={depth + 1} />
        </div>
      ))}
    </div>
  );
}
