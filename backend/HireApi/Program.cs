// HireApi - thin proxy between the React frontend and the MouRio workflows.
// The 4 MouRio API keys live in user-secrets (never in code or the frontend).
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddSingleton(sp =>
    new CandidateStore(Path.Combine(builder.Environment.ContentRootPath, "data", "candidates.json")));

var frontendUrl = builder.Configuration["FrontendUrl"] ?? "http://localhost:5173";
builder.Services.AddCors(o => o.AddDefaultPolicy(p =>
    p.WithOrigins(frontendUrl).AllowAnyHeader().AllowAnyMethod()));

builder.Services.AddHttpClient("mourio", c =>
{
    c.BaseAddress = new Uri(builder.Configuration["MouRio:BaseUrl"] ?? "https://mourio.azurewebsites.net");
    c.Timeout = TimeSpan.FromMinutes(4);
});

var app = builder.Build();
app.UseCors();

const long MaxFileBytes = 5 * 1024 * 1024;
string[] allowedExt = [".pdf", ".doc", ".docx", ".rtf", ".txt"];

string? Key(string name) => app.Configuration[$"MouRio:Keys:{name}"];

async Task<IResult> Forward(IHttpClientFactory f, string path, string keyName, HttpContent content)
{
    var key = Key(keyName);
    if (string.IsNullOrWhiteSpace(key))
        return Results.Problem($"Missing secret MouRio:Keys:{keyName}. Set it with dotnet user-secrets.", statusCode: 500);

    var client = f.CreateClient("mourio");
    using var req = new HttpRequestMessage(HttpMethod.Post, path) { Content = content };
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
    try
    {
        using var res = await client.SendAsync(req);
        var body = await res.Content.ReadAsStringAsync();
        app.Logger.LogInformation("MouRio {Path} -> {Status}", path, (int)res.StatusCode);
        return Results.Content(body, "application/json", Encoding.UTF8, (int)res.StatusCode);
    }
    catch (Exception ex)
    {
        app.Logger.LogError(ex, "MouRio {Path} failed", path);
        return Results.Problem("MouRio call failed: " + ex.Message, statusCode: 502);
    }
}

static StringContent Json(object o) =>
    new(JsonSerializer.Serialize(o), Encoding.UTF8, "application/json");

// Free check - no MouRio call. Shows which keys are configured (never the values).
app.MapGet("/api/health", () => Results.Ok(new
{
    status = "ok",
    keys = new
    {
        intake = !string.IsNullOrWhiteSpace(Key("Intake")),
        resume = !string.IsNullOrWhiteSpace(Key("Resume")),
        interview = !string.IsNullOrWhiteSpace(Key("Interview")),
        report = !string.IsNullOrWhiteSpace(Key("Report"))
    }
}));

// 1. Apply -> Hire - Application Intake
app.MapPost("/api/apply", async (HttpRequest http, IHttpClientFactory f) =>
{
    if (!http.HasFormContentType) return Results.BadRequest("Use multipart/form-data");
    var form = await http.ReadFormAsync();

    var email = form["candidate_email"].ToString().Trim();
    var role = form["role_title"].ToString().Trim();
    var jd = form["jd_text"].ToString().Trim();
    var resumeText = form["resume_text"].ToString();
    var file = form.Files.GetFile("resume");

    if (email == "" || role == "" || jd == "")
        return Results.BadRequest("candidate_email, role_title and jd_text are required");
    if (file == null && resumeText.Trim() == "")
        return Results.BadRequest("Upload a resume file or paste resume_text");

    var content = new MultipartFormDataContent();
    content.Add(new StringContent(JsonSerializer.Serialize(new
    {
        candidate_email = email,
        role_title = role,
        jd_text = jd,
        resume_text = resumeText
    }), Encoding.UTF8), "inputs");
    content.Add(new StringContent("false"), "stream");

    if (file != null)
    {
        var ext = Path.GetExtension(file.FileName).ToLowerInvariant();
        if (!allowedExt.Contains(ext)) return Results.BadRequest("File type not allowed (pdf, doc, docx, rtf, txt)");
        if (file.Length > MaxFileBytes) return Results.BadRequest("File too large (max 5 MB)");

        var fc = new StreamContent(file.OpenReadStream());
        fc.Headers.ContentType = new MediaTypeHeaderValue(
            string.IsNullOrEmpty(file.ContentType) ? "application/octet-stream" : file.ContentType);
        content.Add(fc, "files", Path.GetFileName(file.FileName));
    }

    return await Forward(f, "/api/v1/run/upload", "Intake", content);
});

// 2. Interview turn -> Hire - Live Interview
app.MapPost("/api/interview", async (ChatReq r, IHttpClientFactory f) =>
{
    if ((r.content ?? "").Length > 20000) return Results.BadRequest("Message too long");

    // First message: no session_id - MouRio creates the session and returns data.session_id.
    object body = string.IsNullOrWhiteSpace(r.session_id)
        ? new { content = r.content ?? "", stream = false }
        : new { content = r.content ?? "", session_id = r.session_id, stream = false };

    return await Forward(f, "/api/v1/chat", "Interview", Json(body));
});

// Runs a MouRio pipeline and returns its Finish outputs (values holding JSON text are parsed).
async Task<JsonObject> RunWorkflow(IHttpClientFactory f, string keyName, object inputs)
{
    var key = Key(keyName);
    if (string.IsNullOrWhiteSpace(key)) throw new InvalidOperationException($"Missing secret MouRio:Keys:{keyName}");
    var client = f.CreateClient("mourio");
    using var req = new HttpRequestMessage(HttpMethod.Post, "/api/v1/run") { Content = Json(new { inputs, stream = false }) };
    req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
    using var res = await client.SendAsync(req);
    var text = await res.Content.ReadAsStringAsync();
    app.Logger.LogInformation("MouRio run ({Workflow}) -> {Status}", keyName, (int)res.StatusCode);
    if (!res.IsSuccessStatusCode)
        throw new InvalidOperationException($"MouRio returned {(int)res.StatusCode}: {text[..Math.Min(300, text.Length)]}");

    var root = JsonNode.Parse(text);
    var data = Get(root, "data") ?? root;
    var outputs = (Get(data, "outputs") ?? Get(data, "output") ?? Get(Get(data, "result"), "outputs") ?? data) as JsonObject ?? new JsonObject();
    var result = new JsonObject();
    foreach (var (k, v) in outputs) result[k] = ParseJsonText(v);
    return result;
}

static JsonNode? Get(JsonNode? node, string key) =>
    node is JsonObject o && o.TryGetPropertyValue(key, out var v) ? v : null;

static string Str(JsonNode? node) =>
    node is JsonValue v && v.TryGetValue<string>(out var s) ? s : "";

// A field as text: strings as-is, objects/arrays as JSON.
static string AsJsonText(JsonNode? node) =>
    node is null ? "" : node is JsonValue v && v.TryGetValue<string>(out var s) ? s : node.ToJsonString();

static JsonNode? ParseJsonText(JsonNode? v)
{
    var s = Str(v).Trim();
    if (s.StartsWith('{') || s.StartsWith('['))
    {
        try { return JsonNode.Parse(s); } catch { /* keep as text */ }
    }
    return v?.DeepClone();
}

static int QuestionCount(JsonNode? analysis)
{
    var qb = Get(analysis, "question_bank");
    return qb is JsonArray a ? a.Count : Get(qb, "questions") is JsonArray q ? q.Count : 0;
}

static string CandidateName(JsonObject c)
{
    var name = Str(Get(Get(c, "analysis"), "candidate_name"));
    if (name == "") name = Str(Get(Get(c, "intake"), "candidate_name"));
    return name != "" ? name : Str(Get(c, "candidate_name"));
}

// The interview link works only for shortlisted/borderline candidates or ones a recruiter invited.
static bool InterviewAllowed(JsonObject c) =>
    Str(Get(Get(c, "intake"), "decision")) is "shortlist" or "borderline" ||
    Str(Get(c, "recruiter_decision")) == "invite_interview";

static bool InterviewTerminated(JsonObject c) => Str(Get(c, "stage")) == "terminated";

static bool InterviewDone(JsonObject c) => AsJsonText(Get(c, "transcript")) != "" || InterviewTerminated(c);

// Integrity limits (same numbers as the frontend's proctor.js):
// 3+ events -> report forced to "needs_review"; 5 events -> interview ended automatically.
const int IntegrityFlagAt = 3;

static int IntegrityCount(JsonObject c) => Get(c, "integrity") is JsonArray a ? a.Count : 0;

// MouRio's Final script doesn't know about integrity, so enforce the review rule here.
static void ApplyIntegrityRule(JsonObject report, int events)
{
    if (events < IntegrityFlagAt) return;
    report["status"] = "needs_review";
    if (Get(report, "report") is JsonObject inner)
    {
        var flags = Get(inner, "guardrail_flags") as JsonArray ?? new JsonArray();
        flags = (JsonArray)flags.DeepClone();
        flags.Add($"integrity_events: {events} (switching tabs/windows, leaving full screen, copy/paste, camera off, people or a phone in view)");
        inner["guardrail_flags"] = flags;
    }
}

// Identity not confirmed (ID/selfie mismatch, failed liveness, or a different face during the interview)
// -> report forced to "needs_review". A recruiter decides; the model never rejects on its own.
static void ApplyIdentityRule(JsonObject report, JsonObject c)
{
    var idn = Get(c, "identity");
    var status = Str(Get(idn, "status"));
    var mismatches = Get(idn, "live_mismatches") is JsonValue v && v.TryGetValue<int>(out var n) ? n : 0;
    string? flag = status == "" ? "identity_not_checked: the candidate did not complete the identity check"
        : status != "verified" ? $"identity_needs_review: {Str(Get(idn, "status_reason"))}"
        : mismatches >= IdRules.LiveMismatchFlagAt ? $"identity_live_mismatch: a different face was seen {mismatches} time(s) during the interview"
        : null;
    if (flag is null) return;
    report["status"] = "needs_review";
    if (Get(report, "report") is JsonObject inner)
    {
        var flags = (JsonArray)((Get(inner, "guardrail_flags") as JsonArray)?.DeepClone() ?? new JsonArray());
        flags.Add(flag);
        inner["guardrail_flags"] = flags;
    }
}

// Audit & Report for a finished interview; the result is stored on the candidate (recruiters only).
async Task<bool> GenerateReport(string id, IHttpClientFactory f, CandidateStore store)
{
    var c = await store.Get(id);
    if (c is null || !InterviewDone(c) || InterviewTerminated(c)) return false; // terminated interviews get no AI report
    try
    {
        var report = await RunWorkflow(f, "Report", new
        {
            candidate_name = CandidateName(c),
            role_title = Str(Get(c, "role_title")),
            jd_text = Str(Get(c, "jd_text")),
            resume_analysis = AsJsonText(Get(Get(c, "analysis"), "resume_analysis")),
            transcript = AsJsonText(Get(c, "transcript"))
        });
        ApplyIntegrityRule(report, IntegrityCount(c));
        ApplyIdentityRule(report, c);
        await store.Upsert(id, new JsonObject { ["report"] = report, ["stage"] = "report_ready", ["report_error"] = null });
        return true;
    }
    catch (Exception ex)
    {
        app.Logger.LogError(ex, "Report generation failed for {Id}", id);
        await store.Upsert(id, new JsonObject { ["report_error"] = ex.Message });
        return false;
    }
}

// Candidates - listed on the recruiter dashboard.
var idPattern = new Regex("^[A-Za-z0-9-]{1,64}$");
var prepareLock = new SemaphoreSlim(1, 1);

// 3. Interview link (/?interview=<id>): checks the link, prepares the questions on first open.
// Returns only what the candidate's interview page needs - never scores or reports.
app.MapGet("/api/interview-session/{id}", async (string id, CandidateStore store, IHttpClientFactory f) =>
{
    if (!idPattern.IsMatch(id)) return Results.Ok(new { status = "not_found" });
    var c = await store.Get(id);
    if (c is null) return Results.Ok(new { status = "not_found" });

    var role = Str(Get(c, "role_title"));
    if (InterviewTerminated(c)) return Results.Ok(new { status = "terminated", candidate_name = CandidateName(c), role_title = role });
    if (InterviewDone(c)) return Results.Ok(new { status = "completed", candidate_name = CandidateName(c), role_title = role });
    if (!InterviewAllowed(c)) return Results.Ok(new { status = "not_invited", role_title = role });

    if (QuestionCount(Get(c, "analysis")) == 0)
    {
        await prepareLock.WaitAsync();
        try
        {
            c = await store.Get(id) ?? c; // another request may have prepared it meanwhile
            if (QuestionCount(Get(c, "analysis")) == 0)
            {
                var resume = Str(Get(Get(c, "intake"), "resume_text"));
                var jd = Str(Get(c, "jd_text"));
                if (resume == "" || jd == "")
                    return Results.Ok(new { status = "error", message = "Your application details are incomplete. Please contact the recruiter." });

                var analysis = await RunWorkflow(f, "Resume", new { resume_text = resume, jd_text = jd });
                if (QuestionCount(analysis) == 0)
                    return Results.Ok(new { status = "error", message = "We couldn't prepare your interview. Please try again in a few minutes." });

                c = await store.Upsert(id, new JsonObject { ["analysis"] = analysis, ["stage"] = "interview_pending" });
            }
        }
        catch (Exception ex)
        {
            app.Logger.LogError(ex, "Interview preparation failed for {Id}", id);
            return Results.Ok(new { status = "error", message = "We couldn't prepare your interview. Please try again in a few minutes." });
        }
        finally { prepareLock.Release(); }
    }

    var a = Get(c, "analysis");
    return Results.Ok(new JsonObject
    {
        ["status"] = "ready",
        ["candidate_name"] = CandidateName(c),
        ["role_title"] = role,
        ["question_bank"] = Get(a, "question_bank")?.DeepClone(),
        ["resume_analysis"] = Get(a, "resume_analysis")?.DeepClone(),
        ["identity"] = IdentityForCandidate(c)
    });
});

// Integrity events arrive during the interview, so they're kept even if the tab is closed.
app.MapPost("/api/interview-session/{id}/integrity", async (string id, JsonObject body, CandidateStore store) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    var c = await store.Get(id);
    if (c is null || !InterviewAllowed(c) || InterviewDone(c)) return Results.BadRequest("Interview not active");
    await store.Upsert(id, new JsonObject { ["integrity"] = Get(body, "integrity")?.DeepClone() ?? new JsonArray() });
    return Results.Ok();
});

// Interview finished: store it once, then build the report in the background.
app.MapPost("/api/interview-session/{id}/complete", async (string id, JsonObject body, CandidateStore store, IHttpClientFactory f) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    var c = await store.Get(id);
    if (c is null) return Results.NotFound();
    if (!InterviewAllowed(c)) return Results.BadRequest("Interview not allowed");
    if (InterviewDone(c)) return Results.Conflict("Interview already submitted");

    var transcript = Str(Get(body, "transcript"));
    if (transcript == "" || transcript.Length > 500_000) return Results.BadRequest("Invalid transcript");

    await store.Upsert(id, new JsonObject
    {
        ["transcript"] = transcript,
        ["integrity"] = Get(body, "integrity")?.DeepClone() ?? new JsonArray(),
        ["stage"] = "interviewed",
        ["interviewed_at"] = DateTime.UtcNow.ToString("o")
    });
    _ = Task.Run(() => GenerateReport(id, f, store));
    return Results.Ok(new { submitted = true });
});

// Interview ended early by the integrity limit: keep the answers given so far, no AI report.
app.MapPost("/api/interview-session/{id}/terminate", async (string id, JsonObject body, CandidateStore store) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    var c = await store.Get(id);
    if (c is null) return Results.NotFound();
    if (!InterviewAllowed(c)) return Results.BadRequest("Interview not allowed");
    if (InterviewDone(c)) return Results.Conflict("Interview already ended");

    var chat = Get(body, "chat") as JsonArray;
    if (chat is not null && chat.ToJsonString().Length > 500_000) return Results.BadRequest("Chat too large");

    await store.Upsert(id, new JsonObject
    {
        ["stage"] = "terminated",
        ["terminated_reason"] = "integrity_limit",
        ["integrity"] = Get(body, "integrity")?.DeepClone() ?? new JsonArray(),
        ["partial_chat"] = chat?.DeepClone() ?? new JsonArray(),
        ["interviewed_at"] = DateTime.UtcNow.ToString("o")
    });
    return Results.Ok(new { terminated = true });
});

// Recruiter: (re)generate the report for a finished interview.
app.MapPost("/api/candidates/{id}/report", async (string id, CandidateStore store, IHttpClientFactory f) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    var ok = await GenerateReport(id, f, store);
    var c = await store.Get(id);
    return ok && c is not null ? Results.Ok(c) : Results.Problem(Str(Get(c, "report_error")) is { Length: > 0 } e ? e : "Report could not be generated", statusCode: 502);
});

app.MapGet("/api/candidates", async (CandidateStore store) => Results.Ok(await store.List()));

app.MapGet("/api/candidates/{id}", async (string id, CandidateStore store) =>
    await store.Get(id) is { } c ? Results.Ok(c) : Results.NotFound());

app.MapPut("/api/candidates/{id}", async (string id, JsonObject body, CandidateStore store) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    return Results.Ok(await store.Upsert(id, body));
});

app.MapDelete("/api/candidates/{id}", async (string id, CandidateStore store) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    var mediaDir = MediaDir(id);
    if (Directory.Exists(mediaDir)) Directory.Delete(mediaDir, recursive: true); // video + snapshots go too
    return await store.Delete(id) ? Results.NoContent() : Results.NotFound();
});

// Interview media - stored on this server only (data/media/{id}).
const long MaxChunkBytes = 10 * 1024 * 1024;
const long MaxRecordingBytes = 300 * 1024 * 1024;
const int MaxSnapshots = 200;
var snapName = new Regex(@"^\d{13}__[a-z_]{1,40}__q\d{1,2}\.jpg$");

string MediaDir(string id) => Path.Combine(app.Environment.ContentRootPath, "data", "media", id);

// Video arrives in ~5 s pieces; ?start=true begins a new file, later pieces are appended.
app.MapPost("/api/candidates/{id}/recording", async (string id, bool? start, HttpRequest http) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    if (http.ContentLength is > MaxChunkBytes) return Results.BadRequest("Chunk too large");

    var dir = MediaDir(id);
    Directory.CreateDirectory(dir);
    var file = Path.Combine(dir, "recording.webm");
    if (start != true && File.Exists(file) && new FileInfo(file).Length > MaxRecordingBytes)
        return Results.BadRequest("Recording size limit reached");

    await using var fs = new FileStream(file, start == true ? FileMode.Create : FileMode.Append, FileAccess.Write);
    await http.Body.CopyToAsync(fs);
    return Results.Ok(new { size = fs.Length });
});

app.MapGet("/api/candidates/{id}/recording", (string id) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    var file = Path.Combine(MediaDir(id), "recording.webm");
    return File.Exists(file) ? Results.File(file, "video/webm", enableRangeProcessing: true) : Results.NotFound();
});

app.MapPost("/api/candidates/{id}/snapshots", async (string id, SnapshotReq r) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    const string prefix = "data:image/jpeg;base64,";
    if (r.image is null || !r.image.StartsWith(prefix) || r.image.Length > 2_000_000)
        return Results.BadRequest("Expected a JPEG data URL under 1.5 MB");

    var dir = Path.Combine(MediaDir(id), "snapshots");
    Directory.CreateDirectory(dir);
    if (Directory.GetFiles(dir, "*.jpg").Length >= MaxSnapshots) return Results.BadRequest("Snapshot limit reached");

    var reason = Regex.Replace((r.reason ?? "periodic").ToLowerInvariant(), "[^a-z_]", "");
    if (reason == "") reason = "periodic";
    var name = $"{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}__{reason[..Math.Min(40, reason.Length)]}__q{Math.Clamp(r.question ?? 0, 0, 99)}.jpg";
    await File.WriteAllBytesAsync(Path.Combine(dir, name), Convert.FromBase64String(r.image[prefix.Length..]));
    return Results.Ok(new { name });
});

app.MapGet("/api/candidates/{id}/snapshots", (string id) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    var dir = Path.Combine(MediaDir(id), "snapshots");
    if (!Directory.Exists(dir)) return Results.Ok(Array.Empty<object>());
    var list = Directory.GetFiles(dir, "*.jpg")
        .Select(Path.GetFileName)
        .Where(n => n != null && snapName.IsMatch(n))
        .OrderBy(n => n)
        .Select(n =>
        {
            var parts = n!.Split("__");
            return new
            {
                name = n,
                at = DateTimeOffset.FromUnixTimeMilliseconds(long.Parse(parts[0])).ToString("o"),
                reason = parts[1],
                question = int.Parse(parts[2][1..^4]),
                url = $"/api/candidates/{id}/snapshots/{n}"
            };
        });
    return Results.Ok(list);
});

app.MapGet("/api/candidates/{id}/snapshots/{name}", (string id, string name) =>
{
    if (!idPattern.IsMatch(id) || !snapName.IsMatch(name)) return Results.BadRequest("Invalid name");
    var file = Path.Combine(MediaDir(id), "snapshots", name);
    return File.Exists(file) ? Results.File(file, "image/jpeg") : Results.NotFound();
});

// ---------- Identity verification (before the interview starts) ----------
// 1. One-time code sent to the email the candidate applied with (proves they own the application).
// 2. Live selfie with a head-turn liveness check + a photo of a government ID.
// 3. During the interview, camera frames are compared with the enrolment selfie.
// Face descriptors (128 numbers) are computed in the browser with face-api.js; the match decision and
// the images are kept here. A recruiter makes the final call - a mismatch only flags for review.
string IdentityDir(string id) => Path.Combine(MediaDir(id), "identity");

async Task<(JsonObject? c, IResult? error)> LoadActiveInterview(string id, CandidateStore store)
{
    if (!idPattern.IsMatch(id)) return (null, Results.BadRequest("Invalid id"));
    var c = await store.Get(id);
    if (c is null) return (null, Results.NotFound());
    if (!InterviewAllowed(c) || InterviewDone(c)) return (null, Results.BadRequest("Interview not active"));
    return (c, null);
}

async Task<bool> SendOtpEmail(string to, string name, string role, string code)
{
    var host = app.Configuration["Smtp:Host"];
    if (string.IsNullOrWhiteSpace(host)) return false;
    var user = app.Configuration["Smtp:User"];
    using var smtp = new System.Net.Mail.SmtpClient(host, int.TryParse(app.Configuration["Smtp:Port"], out var port) ? port : 587)
    {
        EnableSsl = !string.Equals(app.Configuration["Smtp:EnableSsl"], "false", StringComparison.OrdinalIgnoreCase)
    };
    if (!string.IsNullOrWhiteSpace(user))
        smtp.Credentials = new System.Net.NetworkCredential(user, app.Configuration["Smtp:Password"]);
    var from = app.Configuration["Smtp:From"] ?? user ?? "no-reply@localhost";
    var body = $"Hello{(name != "" ? " " + name : "")},\n\nYour verification code for the {(role != "" ? role + " " : "")}interview is: {code}\n\n" +
               $"It expires in {IdRules.OtpLifetimeMinutes} minutes. If you did not request it, you can ignore this email.";
    using var msg = new System.Net.Mail.MailMessage(from, to, $"Your interview verification code: {code}", body);
    await smtp.SendMailAsync(msg);
    return true;
}

// Send (or resend) the one-time code.
app.MapPost("/api/interview-session/{id}/identity/otp", async (string id, CandidateStore store) =>
{
    var (c, error) = await LoadActiveInterview(id, store);
    if (c is null) return error!;
    var email = Str(Get(c, "candidate_email"));
    if (email == "") return Results.BadRequest("There is no email on your application. Please contact the recruiter.");

    var idn = IdRules.Clone(c);
    if (Get(idn, "email_verified")?.GetValue<bool>() == true) return Results.Ok(new { already_verified = true });

    var now = DateTimeOffset.UtcNow;
    if (DateTimeOffset.TryParse(Str(Get(idn, "otp_sent_at")), out var last) && now - last < TimeSpan.FromSeconds(IdRules.OtpResendSeconds))
        return Results.Json(new { error = "Please wait a moment before requesting another code.", retry_after = (int)(TimeSpan.FromSeconds(IdRules.OtpResendSeconds) - (now - last)).TotalSeconds + 1 }, statusCode: 429);
    var sends = IdRules.Int(idn, "otp_sends");
    if (sends >= IdRules.OtpMaxSends) return Results.Json(new { error = "Too many codes requested. Please contact the recruiter." }, statusCode: 429);

    var code = System.Security.Cryptography.RandomNumberGenerator.GetInt32(0, 1_000_000).ToString("D6");
    idn["otp_hash"] = IdRules.HashOtp(id, code);
    idn["otp_expires"] = now.AddMinutes(IdRules.OtpLifetimeMinutes).ToString("o");
    idn["otp_attempts"] = 0;
    idn["otp_sent_at"] = now.ToString("o");
    idn["otp_sends"] = sends + 1;

    string delivery;
    try
    {
        if (await SendOtpEmail(email, CandidateName(c), Str(Get(c, "role_title")), code)) delivery = "email";
        else if (app.Environment.IsDevelopment())
        {
            // No SMTP configured: demo mode. The code is printed in the backend console and shown on screen.
            app.Logger.LogWarning("Smtp:Host not set - demo OTP for {Id}: {Code}", id, code);
            delivery = "demo";
        }
        else return Results.Problem("Email sending is not configured. Please contact the recruiter.", statusCode: 500);
    }
    catch (Exception ex)
    {
        app.Logger.LogError(ex, "OTP email failed for {Id}", id);
        return Results.Problem("We couldn't send the code. Please try again in a minute.", statusCode: 502);
    }

    await store.Upsert(id, new JsonObject { ["identity"] = idn });
    return Results.Ok(new { sent = true, delivery, email_hint = IdRules.MaskEmail(email), demo_code = delivery == "demo" ? code : null });
});

app.MapPost("/api/interview-session/{id}/identity/otp/verify", async (string id, OtpReq r, CandidateStore store) =>
{
    var (c, error) = await LoadActiveInterview(id, store);
    if (c is null) return error!;
    var idn = IdRules.Clone(c);
    if (Get(idn, "email_verified")?.GetValue<bool>() == true) return Results.Ok(new { verified = true });

    var hash = Str(Get(idn, "otp_hash"));
    if (hash == "") return Results.BadRequest("Please request a code first.");
    if (!DateTimeOffset.TryParse(Str(Get(idn, "otp_expires")), out var exp) || exp < DateTimeOffset.UtcNow)
        return Results.BadRequest("This code has expired. Please request a new one.");
    var attempts = IdRules.Int(idn, "otp_attempts");
    if (attempts >= IdRules.OtpMaxAttempts) return Results.BadRequest("Too many wrong codes. Please request a new one.");

    var code = new string((r.code ?? "").Where(char.IsDigit).ToArray());
    var ok = code.Length == 6 && System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(
        Encoding.ASCII.GetBytes(IdRules.HashOtp(id, code)), Encoding.ASCII.GetBytes(hash));
    if (!ok)
    {
        idn["otp_attempts"] = attempts + 1;
        await store.Upsert(id, new JsonObject { ["identity"] = idn });
        var left = IdRules.OtpMaxAttempts - attempts - 1;
        return Results.BadRequest(left > 0 ? $"That code isn't right. {left} attempt{(left == 1 ? "" : "s")} left." : "Too many wrong codes. Please request a new one.");
    }

    idn.Remove("otp_hash");
    idn.Remove("otp_expires");
    idn["email_verified"] = true;
    idn["email_verified_at"] = DateTime.UtcNow.ToString("o");
    await store.Upsert(id, new JsonObject { ["identity"] = idn });
    return Results.Ok(new { verified = true });
});

// Selfie + ID photo + their face descriptors. Matching ID -> verified; otherwise the candidate can retry,
// and after the last attempt they may continue, flagged for the recruiter to review.
app.MapPost("/api/interview-session/{id}/identity/enroll", async (string id, EnrollReq r, CandidateStore store) =>
{
    var (c, error) = await LoadActiveInterview(id, store);
    if (c is null) return error!;
    var idn = IdRules.Clone(c);
    if (Get(idn, "email_verified")?.GetValue<bool>() != true) return Results.BadRequest("Please verify your email first.");
    if (Get(idn, "enrolled")?.GetValue<bool>() == true) return Results.Ok(IdentityForCandidate(c));

    if (!IdRules.ValidDescriptor(r.selfie_descriptor)) return Results.BadRequest("No clear face found in the selfie. Please try again.");
    var selfie = IdRules.Jpeg(r.selfie);
    var idImage = IdRules.Jpeg(r.id_image);
    if (selfie is null || idImage is null) return Results.BadRequest("Expected JPEG images under 1.5 MB");

    var dir = IdentityDir(id);
    Directory.CreateDirectory(dir);
    await File.WriteAllBytesAsync(Path.Combine(dir, "selfie.jpg"), selfie);
    await File.WriteAllBytesAsync(Path.Combine(dir, "id.jpg"), idImage);

    var attempts = IdRules.Int(idn, "enroll_attempts") + 1;
    double? distance = IdRules.ValidDescriptor(r.id_descriptor) ? IdRules.Distance(r.selfie_descriptor!, r.id_descriptor!) : null;
    var faceMatch = distance is double d && d <= IdRules.IdMatchMaxDistance;
    var live = r.liveness == true;
    var reason = !live ? "liveness check not passed"
        : distance is null ? "no face found on the ID photo"
        : !faceMatch ? $"selfie does not match the ID photo (distance {distance:0.00}, limit {IdRules.IdMatchMaxDistance:0.00})"
        : "";

    idn["enroll_attempts"] = attempts;
    idn["id_distance"] = distance is double dd ? Math.Round(dd, 3) : null;
    idn["liveness"] = live;
    idn["liveness_detail"] = (r.liveness_detail ?? "")[..Math.Min(200, (r.liveness_detail ?? "").Length)];
    idn["id_type"] = (r.id_type ?? "")[..Math.Min(40, (r.id_type ?? "").Length)];
    idn["captured_at"] = DateTime.UtcNow.ToString("o");

    if (reason != "" && attempts < IdRules.MaxEnrollAttempts)
    {
        await store.Upsert(id, new JsonObject { ["identity"] = idn });
        return Results.Ok(new { enrolled = false, reason, attempts_left = IdRules.MaxEnrollAttempts - attempts });
    }

    idn["enrolled"] = true;
    idn["descriptor"] = new JsonArray(r.selfie_descriptor!.Select(x => (JsonNode)JsonValue.Create(Math.Round(x, 5))).ToArray());
    idn["status"] = reason == "" ? "verified" : "review";
    idn["status_reason"] = reason;
    idn["live_checks"] = 0;
    idn["live_mismatches"] = 0;
    var saved = await store.Upsert(id, new JsonObject { ["identity"] = idn });
    return Results.Ok(IdentityForCandidate(saved));
});

// During the interview: is the person on camera the one who enrolled?
app.MapPost("/api/interview-session/{id}/identity/check", async (string id, CheckReq r, CandidateStore store) =>
{
    var (c, error) = await LoadActiveInterview(id, store);
    if (c is null) return error!;
    var idn = IdRules.Clone(c);
    if (Get(idn, "descriptor") is not JsonArray enrolled || enrolled.Count != 128) return Results.BadRequest("Not enrolled");
    if (!IdRules.ValidDescriptor(r.descriptor)) return Results.BadRequest("Invalid descriptor");

    var distance = IdRules.Distance(enrolled.Select(x => x!.GetValue<double>()).ToArray(), r.descriptor!);
    var match = distance <= IdRules.LiveMatchMaxDistance;
    idn["live_checks"] = IdRules.Int(idn, "live_checks") + 1;
    if (!match) idn["live_mismatches"] = IdRules.Int(idn, "live_mismatches") + 1;
    var maxD = Get(idn, "live_max_distance") is JsonValue mv && mv.TryGetValue<double>(out var m) ? m : 0;
    idn["live_max_distance"] = Math.Round(Math.Max(maxD, distance), 3);
    await store.Upsert(id, new JsonObject { ["identity"] = idn });
    return Results.Ok(new { match, distance = Math.Round(distance, 3) });
});

// Recruiter: identity photos and the final human decision.
app.MapGet("/api/candidates/{id}/identity/{name}", (string id, string name) =>
{
    if (!idPattern.IsMatch(id) || name is not ("selfie.jpg" or "id.jpg")) return Results.BadRequest("Invalid name");
    var file = Path.Combine(IdentityDir(id), name);
    return File.Exists(file) ? Results.File(file, "image/jpeg") : Results.NotFound();
});

app.MapPost("/api/candidates/{id}/identity/review", async (string id, ReviewReq r, CandidateStore store) =>
{
    if (!idPattern.IsMatch(id)) return Results.BadRequest("Invalid id");
    if (r.decision is not (null or "confirmed" or "rejected")) return Results.BadRequest("decision must be confirmed, rejected or null");
    var c = await store.Get(id);
    if (c is null) return Results.NotFound();
    var idn = IdRules.Clone(c);
    idn["recruiter_decision"] = r.decision;
    idn["recruiter_note"] = (r.note ?? "")[..Math.Min(500, (r.note ?? "").Length)];
    idn["reviewed_at"] = r.decision is null ? null : DateTime.UtcNow.ToString("o");
    return Results.Ok(await store.Upsert(id, new JsonObject { ["identity"] = idn }));
});

// What the candidate's page may see about the identity check (never descriptors or codes).
static JsonObject IdentityForCandidate(JsonObject c)
{
    var idn = Get(c, "identity");
    var attempts = Get(idn, "enroll_attempts") is JsonValue v && v.TryGetValue<int>(out var n) ? n : 0;
    return new JsonObject
    {
        ["email_hint"] = IdRules.MaskEmail(Str(Get(c, "candidate_email"))),
        ["email_verified"] = Get(idn, "email_verified")?.GetValue<bool>() == true,
        ["enrolled"] = Get(idn, "enrolled")?.GetValue<bool>() == true,
        ["status"] = Str(Get(idn, "status")),
        ["attempts_left"] = Math.Max(0, IdRules.MaxEnrollAttempts - attempts)
    };
}

app.Run();

// Simple JSON-file store - fine for a demo. Use a real database before production.
class CandidateStore(string path)
{
    private readonly SemaphoreSlim _lock = new(1, 1);

    private async Task<Dictionary<string, JsonObject>> Load()
    {
        if (!File.Exists(path)) return new();
        var json = await File.ReadAllTextAsync(path);
        return JsonSerializer.Deserialize<Dictionary<string, JsonObject>>(json) ?? new();
    }

    private async Task Save(Dictionary<string, JsonObject> all)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var tmp = path + ".tmp";
        await File.WriteAllTextAsync(tmp, JsonSerializer.Serialize(all));
        File.Move(tmp, path, overwrite: true);
    }

    public async Task<List<JsonObject>> List()
    {
        await _lock.WaitAsync();
        try
        {
            return (await Load()).Values
                .OrderByDescending(c => c["updated_at"]?.GetValue<string>() ?? "")
                .ToList();
        }
        finally { _lock.Release(); }
    }

    public async Task<JsonObject?> Get(string id)
    {
        await _lock.WaitAsync();
        try { return (await Load()).GetValueOrDefault(id); }
        finally { _lock.Release(); }
    }

    public async Task<JsonObject> Upsert(string id, JsonObject body)
    {
        await _lock.WaitAsync();
        try
        {
            var all = await Load();
            var now = DateTime.UtcNow.ToString("o");
            // Merge: fields not sent are kept (the candidate page and the recruiter each save their own fields).
            var record = all.TryGetValue(id, out var old) ? old : new JsonObject { ["created_at"] = now };
            foreach (var (key, value) in body.ToList())
            {
                if (key is "id" or "created_at") continue;
                record[key] = value?.DeepClone();
            }
            record["id"] = id;
            record["updated_at"] = now;
            all[id] = record;
            await Save(all);
            return record;
        }
        finally { _lock.Release(); }
    }

    public async Task<bool> Delete(string id)
    {
        await _lock.WaitAsync();
        try
        {
            var all = await Load();
            if (!all.Remove(id)) return false;
            await Save(all);
            return true;
        }
        finally { _lock.Release(); }
    }
}

// Identity-check thresholds and helpers. Distances are Euclidean between face-api.js 128-d descriptors:
// same person is usually < 0.45, different people usually > 0.6.
static class IdRules
{
    public const double IdMatchMaxDistance = 0.6;    // ID photo vs selfie (ID photos are older and small, so looser)
    public const double LiveMatchMaxDistance = 0.55; // interview camera vs enrolment selfie
    public const int LiveMismatchFlagAt = 2;         // report flagged after this many mismatching checks
    public const int MaxEnrollAttempts = 3;
    public const int OtpMaxAttempts = 5;
    public const int OtpMaxSends = 5;
    public const int OtpResendSeconds = 45;
    public const int OtpLifetimeMinutes = 10;

    public static JsonObject Clone(JsonObject c) =>
        c.TryGetPropertyValue("identity", out var v) && v is JsonObject o ? (JsonObject)o.DeepClone() : new JsonObject();

    public static int Int(JsonObject o, string key) =>
        o.TryGetPropertyValue(key, out var v) && v is JsonValue jv && jv.TryGetValue<int>(out var n) ? n : 0;

    public static string HashOtp(string id, string code) =>
        Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes($"{id}:{code}")));

    public static string MaskEmail(string email)
    {
        var at = email.IndexOf('@');
        if (at <= 0) return "";
        return email[0] + new string('*', Math.Max(2, Math.Min(6, at - 1))) + email[at..];
    }

    public static bool ValidDescriptor(double[]? d) => d is { Length: 128 } && d.All(x => double.IsFinite(x) && Math.Abs(x) < 10);

    public static double Distance(double[] a, double[] b) => Math.Sqrt(a.Zip(b, (x, y) => (x - y) * (x - y)).Sum());

    public static byte[]? Jpeg(string? dataUrl)
    {
        const string prefix = "data:image/jpeg;base64,";
        if (dataUrl is null || !dataUrl.StartsWith(prefix) || dataUrl.Length > 2_000_000) return null;
        try { return Convert.FromBase64String(dataUrl[prefix.Length..]); } catch { return null; }
    }
}

record SnapshotReq(string? image, string? reason, int? question);
record OtpReq(string? code);
record EnrollReq(string? selfie, string? id_image, double[]? selfie_descriptor, double[]? id_descriptor, bool? liveness, string? liveness_detail, string? id_type);
record CheckReq(double[]? descriptor);
record ReviewReq(string? decision, string? note);
record ChatReq(string content, string? session_id);
