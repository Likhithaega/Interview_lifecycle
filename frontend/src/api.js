// Calls the Python API (/api/*). The free LLM key stays on the server.

async function post(path, body) {
  const isForm = body instanceof FormData;
  const res = await fetch(path, {
    method: "POST",
    headers: isForm ? undefined : { "Content-Type": "application/json" },
    body: isForm ? body : JSON.stringify(body)
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  console.debug(`[api] ${path}`, res.status, data);
  if (!res.ok) throw new Error(errorMessage(data, res.status));
  return data;
}

function errorMessage(data, status) {
  if (typeof data === "string" && data.trim()) return `${status}: ${data.slice(0, 300)}`;
  const msg = data?.detail || data?.error?.message || data?.error || data?.message || data?.title;
  return `${status}: ${typeof msg === "string" ? msg : JSON.stringify(data).slice(0, 300)}`;
}

// Workflow outputs sometimes arrive as JSON text - turn them into objects.
export function parseMaybe(v) {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (s.startsWith("{") || s.startsWith("[")) {
    try { return JSON.parse(s); } catch { /* keep text */ }
  }
  return v;
}

// Pipeline run response -> the Finish node's outputs.
export function outputsOf(res) {
  const d = res?.data ?? res;
  const o = d?.outputs ?? d?.output ?? d?.result?.outputs ?? d?.result ?? d;
  if (!o || typeof o !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(o)) out[k] = parseMaybe(v);
  return out;
}

// Chat response -> the assistant's reply text.
export function chatReplyOf(res) {
  const d = res?.data ?? res;
  if (typeof d === "string") return d;
  const r = d?.content ?? d?.answer ?? d?.reply ?? d?.message?.content ?? d?.output ?? "";
  return typeof r === "string" ? r : JSON.stringify(r);
}

// Chat response -> the session id created on the first turn (sent back on every later turn).
export function chatSessionOf(res) {
  const d = res?.data ?? res;
  return d?.session_id ?? d?.sessionId ?? res?.session_id ?? null;
}

export const api = {
  health: () => fetch("/api/health").then((r) => r.json()),
  apply: (formData) => post("/api/apply", formData),
  interview: (session_id, content) => post("/api/interview", { session_id, content }),

  // Candidate interview link (/?interview=<id>)
  interviewSession: (id) => fetch(`/api/interview-session/${encodeURIComponent(id)}`).then((r) => r.json()),
  saveIntegrity: (id, integrity) => post(`/api/interview-session/${encodeURIComponent(id)}/integrity`, { integrity }),
  completeInterview: (id, transcript, integrity) => post(`/api/interview-session/${encodeURIComponent(id)}/complete`, { transcript, integrity }),
  terminateInterview: (id, integrity, chat) => post(`/api/interview-session/${encodeURIComponent(id)}/terminate`, { integrity, chat }),

  // Identity check before the interview (email code, selfie + ID), and live checks during it
  sendOtp: (id) => post(`/api/interview-session/${encodeURIComponent(id)}/identity/otp`, {}),
  verifyOtp: (id, code) => post(`/api/interview-session/${encodeURIComponent(id)}/identity/otp/verify`, { code }),
  enrollIdentity: (id, body) => post(`/api/interview-session/${encodeURIComponent(id)}/identity/enroll`, body),
  identityCheck: (id, descriptor) => post(`/api/interview-session/${encodeURIComponent(id)}/identity/check`, { descriptor }),
  identityPhotoUrl: (id, name) => `/api/candidates/${encodeURIComponent(id)}/identity/${name}`,
  reviewIdentity: (id, decision, note) => post(`/api/candidates/${encodeURIComponent(id)}/identity/review`, { decision, note }),

  // Recruiter: (re)generate the report for a finished interview
  generateReport: (id) => post(`/api/candidates/${encodeURIComponent(id)}/report`, {}),

  // Recruiter dashboard storage (our backend only)
  listCandidates: () => fetch("/api/candidates").then((r) => r.ok ? r.json() : Promise.reject(new Error("Could not load candidates"))),
  saveCandidate: (id, record) => fetch(`/api/candidates/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(record)
  }).then((r) => { if (!r.ok) throw new Error("Could not save candidate"); }),
  deleteCandidate: (id) => fetch(`/api/candidates/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // Interview recording + snapshots (stored on our backend only)
  uploadRecordingChunk: (id, blob, start) =>
    fetch(`/api/candidates/${encodeURIComponent(id)}/recording${start ? "?start=true" : ""}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: blob
    }).then((r) => { if (!r.ok) throw new Error("Recording upload failed"); }),
  saveSnapshot: (id, image, reason, question) =>
    fetch(`/api/candidates/${encodeURIComponent(id)}/snapshots`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image, reason, question })
    }),
  listSnapshots: (id) => fetch(`/api/candidates/${encodeURIComponent(id)}/snapshots`).then((r) => (r.ok ? r.json() : [])),
  recordingUrl: (id) => `/api/candidates/${encodeURIComponent(id)}/recording`
};
