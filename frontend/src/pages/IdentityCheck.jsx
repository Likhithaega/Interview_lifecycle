import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { detectFaces, distance, frameToJpeg, loadFaceApi } from "../faceid.js";

// Before the interview: confirm the person taking it is the applicant.
// 1. Code sent to the application email  2. Live selfie with a head-turn check  3. Photo of a government ID.
const ID_TYPES = ["Aadhaar card", "PAN card", "Passport", "Driving licence", "Voter ID", "Other government ID"];
const TURN = 0.12;      // how far the head must turn (see yawOf in faceid.js)
const CENTER = 0.07;    // "facing the camera"
const LIVE_FACE_MAX = 0.3; // on a camera ID shot, faces wider than 30% of the frame are the candidate, not the ID photo

export default function IdentityCheck({ candidateId, candidateName, identity, onDone }) {
  const [step, setStep] = useState(identity?.email_verified ? "selfie" : "email");
  const [selfie, setSelfie] = useState(null); // { canvas, descriptor, detail }
  const [result, setResult] = useState(null);

  return (
    <div className="card narrow">
      <h2>Confirm your identity{candidateName ? ` — ${candidateName}` : ""}</h2>
      <p className="muted">Before the interview we check that you are the person who applied. This takes about a minute.</p>
      <ol className="idv-steps">
        {[["email", "Email code"], ["selfie", "Selfie"], ["id", "ID photo"], ["result", "Done"]].map(([k, label], i, all) => {
          const at = all.findIndex(([x]) => x === step);
          return <li key={k} className={i < at ? "done" : i === at ? "active" : ""}>{label}</li>;
        })}
      </ol>

      {step === "email" && <EmailStep candidateId={candidateId} hint={identity?.email_hint} onVerified={() => setStep("selfie")} />}
      {step === "selfie" && <SelfieStep onCaptured={(s) => { setSelfie(s); setStep("id"); }} />}
      {step === "id" && (
        <IdStep
          candidateId={candidateId}
          selfie={selfie}
          onRetakeSelfie={() => { setSelfie(null); setStep("selfie"); }}
          onResult={(r) => { setResult(r); setStep("result"); }}
        />
      )}
      {step === "result" && (
        <ResultStep
          result={result}
          onRetry={() => { setSelfie(null); setResult(null); setStep("selfie"); }}
          onContinue={() => onDone({ ...identity, ...result })}
        />
      )}
    </div>
  );
}

function EmailStep({ candidateId, hint, onVerified }) {
  const [sent, setSent] = useState(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [wait, setWait] = useState(0);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  async function send() {
    setErr(""); setBusy(true);
    try {
      const r = await api.sendOtp(candidateId);
      if (r.already_verified) return onVerified();
      setSent(r); setWait(45);
    } catch (ex) { setErr(clean(ex.message)); }
    finally { setBusy(false); }
  }

  async function verify(e) {
    e.preventDefault();
    setErr(""); setBusy(true);
    try { await api.verifyOtp(candidateId, code); onVerified(); }
    catch (ex) { setErr(clean(ex.message)); }
    finally { setBusy(false); }
  }

  return (
    <div className="setup-step">
      <h4>1. Verify your email</h4>
      {!sent ? (
        <>
          <p>We'll send a 6-digit code to the email you applied with{hint ? <> (<b>{hint}</b>)</> : ""}.</p>
          <button className="btn primary" onClick={send} disabled={busy}>{busy ? "Sending…" : "Send code"}</button>
        </>
      ) : (
        <form onSubmit={verify}>
          <p>Enter the code sent to <b>{sent.email_hint || hint}</b>. It expires in 10 minutes.</p>
          {sent.delivery === "demo" && (
            <p className="idv-demo">Demo mode (no email server set up): your code is <b>{sent.demo_code}</b></p>
          )}
          <div className="row">
            <input className="otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="123456"
              value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus />
            <button className="btn primary" disabled={busy || code.length !== 6}>Verify</button>
            <button type="button" className="btn ghost" onClick={send} disabled={busy || wait > 0}>{wait > 0 ? `Resend in ${wait}s` : "Resend code"}</button>
          </div>
        </form>
      )}
      {err && <p className="error">{err}</p>}
    </div>
  );
}

// Own camera stream at a higher resolution than the interview's, so the ID photo is readable.
function useHdCamera() {
  const streamRef = useRef(null);
  const elRef = useRef(null);
  const [on, setOn] = useState(false);
  const [error, setError] = useState("");

  const start = useCallback(async () => {
    setError("");
    try {
      streamRef.current = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      if (elRef.current) elRef.current.srcObject = streamRef.current;
      setOn(true);
    } catch (e) {
      setError(e?.name === "NotAllowedError"
        ? "Camera permission was blocked. Click the camera icon in the address bar to allow it, then try again."
        : "Could not start the camera: " + (e?.message || e));
    }
  }, []);

  const stop = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setOn(false);
  }, []);
  useEffect(() => stop, [stop]);

  const videoRef = useCallback((el) => {
    elRef.current = el;
    if (el && streamRef.current) el.srcObject = streamRef.current;
  }, []);

  return { on, error, start, stop, videoRef, getVideo: () => elRef.current };
}

function SelfieStep({ onCaptured }) {
  const cam = useHdCamera();
  const [consent, setConsent] = useState(false);
  const [phase, setPhase] = useState("idle"); // idle | loading | look | turn | center | capturing
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const runRef = useRef(0);

  useEffect(() => () => { runRef.current++; }, []);

  async function begin() {
    setErr("");
    if (!cam.on) await cam.start();
    setPhase("loading");
    try { await loadFaceApi(); } catch { setErr("The face check couldn't load. Please refresh the page and try again."); setPhase("idle"); return; }
    const run = ++runRef.current;
    let minYaw = 0, maxYaw = 0, sawLeft = false, sawRight = false;
    const started = Date.now();
    setPhase("look");

    while (run === runRef.current) {
      await new Promise((r) => setTimeout(r, 200));
      const v = cam.getVideo();
      if (!v || v.readyState < 2) continue;
      let faces;
      try { faces = await detectFaces(v, { fast: true, descriptors: false }); } catch { continue; }
      if (run !== runRef.current) return;
      if (Date.now() - started > 45000) { setErr("The check timed out. Make sure your face is well lit, then try again."); setPhase("idle"); return; }
      if (faces.length !== 1) { setMsg(faces.length ? "Only you should be in view." : "We can't see your face — move into the frame."); continue; }

      const y = faces[0].yaw;
      minYaw = Math.min(minYaw, y); maxYaw = Math.max(maxYaw, y);
      if (y < -TURN) sawLeft = true;
      if (y > TURN) sawRight = true;

      if (!sawLeft && !sawRight) { setPhase("turn"); setMsg("Slowly turn your head to one side…"); }
      else if (!(sawLeft && sawRight)) { setPhase("turn"); setMsg("Good — now slowly turn to the other side…"); }
      else if (Math.abs(y) > CENTER) { setPhase("center"); setMsg("Great — now look straight at the camera."); }
      else {
        setPhase("capturing"); setMsg("Hold still…");
        await new Promise((r) => setTimeout(r, 400));
        const canvas = frameToJpeg(cam.getVideo());
        const found = canvas ? await detectFaces(canvas, { minScore: 0.5 }) : [];
        if (run !== runRef.current) return;
        if (found.length !== 1 || !found[0].descriptor) { setPhase("center"); setMsg("Look straight at the camera and hold still."); continue; }
        cam.stop();
        onCaptured({ canvas, descriptor: found[0].descriptor, detail: `head turn ${minYaw.toFixed(2)} to ${maxYaw.toFixed(2)}` });
        return;
      }
    }
  }

  const running = phase !== "idle";
  return (
    <div className="setup-step">
      <h4>2. Take a live selfie</h4>
      <div className="idv-cam">
        <video ref={cam.videoRef} autoPlay muted playsInline className={"idv-video mirror" + (cam.on ? "" : " hidden")} />
        {!cam.on && <div className="idv-placeholder">📷</div>}
        {running && <div className="idv-prompt">{phase === "loading" ? "Loading face check…" : msg || "Look at the camera"}</div>}
      </div>
      {!running && (
        <>
          <label className="check">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            <span>I agree that my selfie and a photo of my ID are used to confirm my identity for this interview. They are visible only to the recruiter and are deleted when my application is deleted.</span>
          </label>
          <button className="btn primary" onClick={begin} disabled={!consent}>Start selfie check</button>
          <p className="muted small">You'll be asked to turn your head slowly to each side, then look at the camera. Use good lighting and remove sunglasses or a mask.</p>
        </>
      )}
      {(err || cam.error) && <p className="error">{err || cam.error}</p>}
    </div>
  );
}

function IdStep({ candidateId, selfie, onRetakeSelfie, onResult }) {
  const cam = useHdCamera();
  const [idType, setIdType] = useState(ID_TYPES[0]);
  const [shot, setShot] = useState(null); // { canvas, descriptor, url }
  const [failed, setFailed] = useState(null); // last image where no ID photo was found, shown to help retake
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const fileRef = useRef(null);

  // The ID's photo face. ID photos are small and printed, so try several passes until one finds it:
  // whole image -> card area cropped and enlarged (lower threshold) -> a second detector on the enlarged crop.
  // On a camera shot, the candidate's own (large) face behind the card is ignored. If several faces remain,
  // take the one least like the selfie, so holding up someone else's ID is caught.
  async function findIdFace(canvas, fromCamera) {
    const pick = (faces, maxRatio) => {
      let f = faces.filter((x) => x.descriptor);
      if (fromCamera) f = f.filter((x) => x.widthRatio < maxRatio);
      f.sort((a, b) => distance(b.descriptor, selfie.descriptor) - distance(a.descriptor, selfie.descriptor));
      return f[0] || null;
    };
    const passes = [
      async () => [canvas, pick(await detectFaces(canvas, { minScore: 0.3 }), LIVE_FACE_MAX)],
      async () => {
        const crop = enlarge(canvas, fromCamera ? CARD_AREA : null);
        return [crop, pick(await detectFaces(crop, { minScore: 0.2 }), 0.45)];
      },
      async () => {
        const crop = enlarge(canvas, fromCamera ? CARD_AREA : null);
        return [crop, pick(await detectFaces(crop, { fast: true, inputSize: 608, minScore: 0.3 }), 0.45)];
      },
      // Webcams are low resolution, so the ID photo can be ~25 px wide: search overlapping tiles, each enlarged.
      async () => {
        for (const tile of tiles(fromCamera ? CARD_AREA : { x: 0, y: 0, w: 1, h: 1 })) {
          const crop = enlarge(canvas, tile, 900);
          const face = pick(await detectFaces(crop, { minScore: 0.25 }), 0.6)
            || pick(await detectFaces(crop, { fast: true, inputSize: 416, minScore: 0.3 }), 0.6);
          if (face) return [crop, face];
        }
        return [canvas, null];
      }
    ];
    for (const pass of passes) {
      const [src, face] = await pass();
      if (face) return (await refineSmallFace(src, face)) || face.descriptor;
    }
    // Only a big face was found: that's the candidate, not the ID photo.
    const all = await detectFaces(canvas, { minScore: 0.3, descriptors: false });
    if (fromCamera && all.length && all.every((x) => x.widthRatio >= LIVE_FACE_MAX)) return "own_face";
    return null;
  }

  async function use(canvas, fromCamera) {
    setErr(""); setFailed(null); setBusy("Looking for the photo on your ID…");
    try {
      const descriptor = await findIdFace(canvas, fromCamera);
      if (!descriptor || descriptor === "own_face") {
        setFailed({ canvas, url: canvas.toDataURL("image/jpeg", 0.8) });
        setErr(descriptor === "own_face"
          ? "We can see your face but not your ID. Hold the ID card up close to the camera, photo side facing it."
          : fromCamera
            ? "We couldn't find the photo on your ID. Hold the card inside the dashed frame, tilt it slightly to remove glare, and keep it still. Or upload a clear photo of it instead."
            : "We couldn't find a face on that image. Upload a clear, well-lit photo of the photo side of your ID.");
        return;
      }
      setShot({ canvas, descriptor, url: canvas.toDataURL("image/jpeg", 0.85) });
      cam.stop();
    } catch {
      setErr("Something went wrong reading the photo. Please try again.");
    } finally { setBusy(""); }
  }

  // Last resort: the candidate clicks the photo on their ID; we crop around that point, enlarge and read it.
  async function markPhoto(e) {
    const img = e.currentTarget.getBoundingClientRect();
    const { canvas } = failed;
    const px = ((e.clientX - img.left) / img.width) * canvas.width;
    const py = ((e.clientY - img.top) / img.height) * canvas.height;
    const side = Math.max(60, canvas.width * 0.22);
    const area = {
      x: Math.max(0, px - side / 2) / canvas.width,
      y: Math.max(0, py - side / 2) / canvas.height,
      w: Math.min(side, canvas.width - Math.max(0, px - side / 2)) / canvas.width,
      h: Math.min(side, canvas.height - Math.max(0, py - side / 2)) / canvas.height
    };
    setErr(""); setBusy("Reading the photo you marked…");
    try {
      const crop = enlarge(canvas, area, 600);
      const faces = [
        ...(await detectFaces(crop, { minScore: 0.1 })),
        ...(await detectFaces(crop, { fast: true, inputSize: 416, minScore: 0.15 }))
      ].filter((f) => f.descriptor).sort((a, b) => b.score - a.score);
      if (!faces.length) {
        setErr("We still couldn't read a face there. Click right on the face in the ID photo, or upload a clearer phone photo of your ID.");
        return;
      }
      setShot({ canvas, descriptor: faces[0].descriptor, url: canvas.toDataURL("image/jpeg", 0.85) });
      setFailed(null);
      cam.stop();
    } catch {
      setErr("Something went wrong reading the photo. Please try again.");
    } finally { setBusy(""); }
  }

  async function capture() {
    const canvas = frameToJpeg(cam.getVideo(), 1280, 0.9);
    if (canvas) await use(canvas, true);
  }

  async function upload(e) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!/^image\//.test(file.type)) { setErr("Please choose a photo (JPG or PNG)."); return; }
    const img = new Image();
    img.onload = () => { use(frameToJpeg(img, 1280, 0.9), false); URL.revokeObjectURL(img.src); };
    img.onerror = () => setErr("That image couldn't be opened.");
    img.src = URL.createObjectURL(file);
  }

  async function submit() {
    setErr(""); setBusy("Checking…");
    try {
      const r = await api.enrollIdentity(candidateId, {
        selfie: selfie.canvas.toDataURL("image/jpeg", 0.85),
        id_image: shot.url,
        selfie_descriptor: selfie.descriptor,
        id_descriptor: shot.descriptor,
        liveness: true,
        liveness_detail: selfie.detail,
        id_type: idType
      });
      onResult(r);
    } catch (ex) { setErr(clean(ex.message)); }
    finally { setBusy(""); }
  }

  return (
    <div className="setup-step">
      <h4>3. Photo of your government ID</h4>
      <div className="row idv-row">
        <img src={selfie.canvas.toDataURL("image/jpeg", 0.7)} alt="Your selfie" className="idv-thumb" />
        <span className="ok">✓ Selfie taken</span>
        <button className="btn ghost small-btn" onClick={onRetakeSelfie} disabled={!!busy}>Retake</button>
      </div>
      <label>ID type{" "}
        <select value={idType} onChange={(e) => setIdType(e.target.value)} disabled={!!busy}>
          {ID_TYPES.map((t) => <option key={t}>{t}</option>)}
        </select>
      </label>
      <p className="muted small">Use the side with your photo. Make sure the photo is clear and not covered by glare.</p>

      {shot ? (
        <>
          <img src={shot.url} alt="Your ID" className="idv-shot" />
          <div className="row">
            <button className="btn primary" onClick={submit} disabled={!!busy}>{busy || "Submit for verification"}</button>
            <button className="btn ghost" onClick={() => setShot(null)} disabled={!!busy}>Retake</button>
          </div>
        </>
      ) : (
        <>
          {cam.on && (
            <div className="idv-cam">
              <video ref={cam.videoRef} autoPlay muted playsInline className="idv-video" />
              <div className="idv-card-guide" />
              <div className="idv-prompt">Hold your ID inside the frame</div>
            </div>
          )}
          <div className="row">
            {cam.on
              ? <button className="btn primary" onClick={capture} disabled={!!busy}>{busy || "📸 Capture ID"}</button>
              : <button className="btn primary" onClick={cam.start} disabled={!!busy}>📷 Use camera</button>}
            <button className="btn" onClick={() => fileRef.current?.click()} disabled={!!busy}>⬆ Upload a photo</button>
            <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }} onChange={upload} />
          </div>
          {busy && !cam.on && <p className="muted"><span className="spinner" /> {busy}</p>}
          {failed && !busy && (
            <div className="idv-failed">
              <img src={failed.url} alt="Last capture - click the photo on your ID" className="idv-shot idv-clickable" onClick={markPhoto} />
              <span className="small"><b>Click the face in the ID photo</b> on this image to mark it, or capture again.</span>
            </div>
          )}
        </>
      )}
      {(err || cam.error) && <p className="error">{err || cam.error}</p>}
    </div>
  );
}

function ResultStep({ result, onRetry, onContinue }) {
  if (!result?.enrolled) {
    return (
      <div className="setup-step">
        <h4>⚠ We couldn't confirm your identity</h4>
        <p>{friendlyReason(result?.reason)}</p>
        <p className="muted">{result?.attempts_left} attempt{result?.attempts_left === 1 ? "" : "s"} left. Use good lighting, look straight at the camera and make sure your ID photo is clear.</p>
        <button className="btn primary" onClick={onRetry}>Try again</button>
      </div>
    );
  }
  return (
    <div className="setup-step">
      {result.status === "verified" ? (
        <>
          <h4 className="ok">✓ Identity confirmed</h4>
          <p>Thank you. Your face will be checked again a few times during the interview.</p>
        </>
      ) : (
        <>
          <h4>Identity sent for review</h4>
          <p>We couldn't confirm your identity automatically. You can still take the interview — the recruiter will check your photos.</p>
        </>
      )}
      <button className="btn primary big" onClick={onContinue}>Continue to interview →</button>
    </div>
  );
}

// Area inside the dashed card guide (a little wider than drawn, as fractions of the frame).
const CARD_AREA = { x: 0.08, y: 0.04, w: 0.84, h: 0.86 };

// Overlapping 3 x 2 tiles covering an area (fractions of the frame).
function tiles(area, cols = 3, rows = 2, overlap = 0.35) {
  const tw = area.w / (cols - (cols - 1) * overlap), th = area.h / (rows - (rows - 1) * overlap);
  const out = [];
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++)
      out.push({ x: area.x + c * tw * (1 - overlap), y: area.y + r * th * (1 - overlap), w: tw, h: th });
  return out;
}

// Crop (optional) and enlarge to ~targetWidth px, so a small printed ID photo has enough pixels to detect.
function enlarge(canvas, area, targetWidth = 1600) {
  const sx = area ? canvas.width * area.x : 0, sy = area ? canvas.height * area.y : 0;
  const sw = area ? canvas.width * area.w : canvas.width, sh = area ? canvas.height * area.h : canvas.height;
  const scale = Math.max(1, targetWidth / sw);
  const c = document.createElement("canvas");
  c.width = Math.round(sw * scale);
  c.height = Math.round(sh * scale);
  const ctx = c.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}

// Small ID photos give weak descriptors: crop around the face, enlarge, and read it again.
async function refineSmallFace(canvas, face) {
  if (face.box.width >= 110) return null;
  const { x, y, width, height } = face.box;
  const m = width * 0.8;
  const sx = Math.max(0, x - m), sy = Math.max(0, y - m);
  const sw = Math.min(canvas.width - sx, width + 2 * m), sh = Math.min(canvas.height - sy, height + 2 * m);
  const c = document.createElement("canvas");
  c.width = 400;
  c.height = Math.round((sh / sw) * 400);
  const ctx = c.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, c.width, c.height);
  try {
    const faces = (await detectFaces(c, { minScore: 0.3 })).filter((f) => f.descriptor);
    faces.sort((a, b) => b.box.width - a.box.width);
    return faces[0]?.descriptor || null;
  } catch { return null; }
}

function friendlyReason(reason = "") {
  if (reason.startsWith("selfie does not match")) return "Your selfie doesn't match the photo on your ID.";
  if (reason.startsWith("no face")) return "We couldn't read the photo on your ID.";
  if (reason.startsWith("liveness")) return "The live selfie check wasn't completed.";
  return reason || "Please try again.";
}

const clean = (m = "") => m.replace(/^\d{3}:\s*/, "");
