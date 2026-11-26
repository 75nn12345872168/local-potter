# LocalPotter (`local-potter`)

A zero-cost (`$0.00`), zero-dependency Automated Prompt Optimization Studio (Node.js 22+ ESM + built-in `node:sqlite` + vanilla HTML/CSS/JS) with full **Arabic / English / French + RTL** support.

## Key Capabilities
- **Strict Train / Unseen Holdout (OOS) 70/30 Split**: Prevents prompt overfitting with zero Holdout leakage into optimizer meta-prompts.
- **Two Evaluation Modes**:
  1. **Structured JSON (Deterministic)**: `valid_json`, strict `schema_match`, `no_hallucinated_urls`, ReDoS-safe `/pattern/flags` + exact matching, and optional Arabic/French text normalization (`tashkeel`, `hamza`, `tatweel`, Arabic-Indic digits, French accents).
  2. **Open-Text Rubric (LLM Judge)**: Goal → Smart Setup (binary criteria + 6 test cases), single-call `temperature=0` Reason-Before-Verdict binary judge, Anti-Verbosity & Clean/Negative-Control guards, Cross-Model judging, partial fractional scoring, `+Fixed / -Regressed` tracking, surgical anti-bloat mutations, and Round 0 rubric calibration before locking at Round 1.
- **Strict `$0.00` Multi-Provider Failover + SQLite Cache**: Automatic failover across `Groq → Gemini → OpenRouter (:free only) → Ollama` with per-provider/model Circuit Breaker, bounded concurrency, and `llm_cache`.
- **Trilingual UI (`AR | EN | FR`) + RTL**: Instant header language switcher, logical CSS RTL layout, Language Lock for prompt mutations, Model Shift indicators, and Visual Diff + provider-accurate code export (`JavaScript ESM`, `Python`, `JSON`).

---

## Local Quick Start (Windows / macOS / Linux)
Requires **Node.js 22.5+** (zero `npm install` packages needed).

```bash
cp .env.example .env
# Add at least one free-tier key (GROQ_API_KEY, GEMINI_API_KEY, or OPENROUTER_API_KEY)
npm start
```

Open **http://127.0.0.1:3850** (`LOCAL_MODE`). Run the automated test suite anytime with:

```bash
npm test
```

---

## One-Click Deployment on Render (Free Web Service)
This repository ships with [`render.yaml`](render.yaml) and GitHub Actions CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

1. Push `local-potter` to a GitHub repository (ensure `.env` and `data/*.db*` are never committed — already listed in `.gitignore`).
2. In **Render Dashboard** → **New +** → **Blueprint**, connect your GitHub repository.
3. Render reads `render.yaml` automatically (`plan: free`, `runtime: node`, `NODE_VERSION: 22`, `PUBLIC_MODE: "1"`, `healthCheckPath: /api/health`, auto-generated `WORKSPACE_SECRET`).
4. Add your free-tier keys (`GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) in Render's Environment Variables panel.
5. *(Recommended)* Enable **"Auto-Deploy After CI Checks Pass"** in Render Service Settings so deployments only proceed when GitHub Actions `npm test` succeeds.

---

## Self-Hosted Docker Deployment
```bash
docker build -t local-potter .
docker run -p 10000:10000 \
  -e PUBLIC_MODE=1 \
  -e WORKSPACE_SECRET="$(openssl rand -hex 32)" \
  -e GROQ_API_KEY="your-free-groq-key" \
  local-potter
```

---

## Security & BYOK Privacy Guarantees
- **Workspace Isolation (`PUBLIC_MODE=1`)**: Every browser visitor receives an isolated `ws_<uuid>` workspace signed with an HMAC-SHA256 `HttpOnly; SameSite=Lax` cookie (`Secure` automatically enabled behind HTTPS proxies). Campaigns, SSE events, and `llm_cache` lookups are strictly isolated per workspace.
- **Bring Your Own Key (BYOK)**:
  - Keys entered in the **API Keys (BYOK)** modal are stored **exclusively in browser `sessionStorage`** (automatically cleared when the browser tab closes).
  - Keys are forwarded per-request via `x-byok-groq`, `x-byok-gemini`, and `x-byok-openrouter` headers and used **strictly in-memory** for that run.
  - BYOK keys are **never written to SQLite**, **never logged to stdout/stderr**, and **never echoed in any API response**.
  - Supplying a BYOK key bypasses the shared free-pool daily quotas (`FREE_DAILY_RUNS_PER_WS`, `FREE_DAILY_SETUPS_PER_WS`, `FREE_DAILY_RUNS_PER_IP`).
- **Hardened Boundaries**: ReDoS-safe regex validation (`isSafeRegex`), `256 KB` max request payload (`413`), record/round/prompt input caps (`400`), OpenRouter strict `:free`-only guardrail, and standard HTTP security headers (`nosniff`, `DENY`, `strict-origin-when-cross-origin`).
