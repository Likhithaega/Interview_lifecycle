# AI Hiring Agent

Independently developed the foundational implementation of an AI-powered recruitment and interview automation platform using Python and freely available Large Language Models (LLMs).

The platform supports intelligent resume screening, candidate matching, adaptive interview questioning, automated evaluation and human-in-the-loop decision support.

The foundational concept was subsequently adapted and developed collaboratively during the MOURI Tech AI.6 Hackathon using organization-provided AI tools and LLMs, where our team reached the finals.

```
React (Vite, :5173)  ->  Python API (:5080)  ->  free LLM (OpenAI-compatible)
```

Screening, interview questions, live answer scoring, and the recruiter report run in Python. The model only reads and writes JSON. Scores, the shortlist cutoff, and the final recommendation are calculated in code. Voice still runs in the browser (speechSynthesis + SpeechRecognition) — use Edge or Chrome.

| Frontend step | API | What the model does |
|---|---|---|
| Apply & screen | POST /api/apply | Match the resume to the job description |
| Prepare interview | GET /api/interview-session/{id} | Write 6 questions from the resume, matching public GitHub repos, and the role |
| Voice interview (each turn) | POST /api/interview | Score the answer, or ask one follow-up |
| Report | POST /api/candidates/{id}/report | Write the recruiter report |

When a shortlisted candidate opens the interview, the API reads their public GitHub profile (from the form or a `github.com/username` link in the resume). Only repositories whose names appear in the resume are given to the question writer.

An optional `GITHUB_TOKEN` in `backend/api/.env` raises the GitHub API rate limit. The interview still runs if GitHub is unreachable.

## One-time setup: a free LLM

Install Python 3.10+, then:

```
cd backend/api
python -m pip install -r requirements.txt
```

`backend/api/.env` is already set for Ollama model `gemma2:2b`. If that file is missing, run `copy .env.example .env` and set `LLM_MODEL` to a name from `ollama list`.

**Ollama (no API key).** Install from https://ollama.com, then pull a model and set `LLM_MODEL` to a name from `ollama list`:

```
ollama pull llama3.2
```

This computer already has `gemma2:2b`, and `backend/api/.env` points at it.

**Groq free tier.** Create a key at https://console.groq.com and set:

```
LLM_BASE_URL=https://api.groq.com/openai/v1
LLM_MODEL=openai/gpt-oss-20b
LLM_API_KEY=your-key
```

**Gemini free tier.** Create a key in Google AI Studio and set:

```
LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
LLM_MODEL=gemini-2.0-flash
LLM_API_KEY=your-key
```

Any other server that speaks the OpenAI chat format works the same way. Leave `LLM_API_KEY` blank only for a local server that does not check keys.

Email codes for the identity check are printed on the interview page when `APP_ENV=development` and SMTP is not set. To send real email, fill in `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM`.

## Run (two terminals)

```
cd backend/api
python -m uvicorn app.main:app --host 127.0.0.1 --port 5080
```

```
cd frontend
npm install
npm run dev
```

Open http://localhost:5173. Free check: http://localhost:5080/api/health shows which model is configured and whether it is reachable.

## Data storage

Everything is stored in `backend/api/data/` (git-ignored, personal data):

- `candidates.json` – candidates, screening, transcript, report, integrity log, recruiter decisions
- `sessions.json` – in-progress interview state
- `media/<candidate-id>/` – interview video, camera snapshots, and identity photos

If `backend/api/data/candidates.json` is missing and the old .NET file exists, the API copies it on startup. The `backend/HireApi` project is the previous MouRio proxy and is not used.

Back this folder up. For production, move to a database and set a retention period.
