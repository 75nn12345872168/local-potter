# LocalPotter (`local-potter`) — Architecture Specification

## 1. Overview & REA Check
**LocalPotter** is a 100% local, `$0.00` operational cost Automated Prompt Optimization Studio inspired by `app.promptpotter.com`, built natively for Windows with zero heavy dependencies (Node.js ESM + built-in `node:sqlite` + vanilla HTML/CSS/JS).

### Reverse Engineering (`morluto/rea`) Status
- Checked local environment: `rea` is not installed locally, and `https://app.promptpotter.com` is gated behind Google authentication.
- Per project guidelines, no heavy browser binaries were downloaded and no login wall was bypassed. The architecture directly implements PromptPotter's core iterative prompt-evolution workflow: labeled dataset ingestion, deterministic Train/Holdout splitting, programmatic evaluation gates, iterative candidate mutation/scoring/promotion, granular call inspection, and Leader export.

## 2. Native Windows Networking
- At startup (`src/env.mjs`, imported first by `src/server.mjs` and `src/llm.mjs`), LocalPotter invokes:
  ```js
  net.setDefaultAutoSelectFamily?.(false);
  ```
  This avoids IPv6 Happy Eyeballs timeout issues in Node.js `fetch` on Windows networks.

## 3. Zero-Cost LLM Engine (`src/llm.mjs`)
- Strict `$0.00` cost enforcement. Provider resolution follows strict priority order:
  1. **Gemini** (`GEMINI_API_KEY` or comma-separated `GEMINI_API_KEYS`) — default `gemini-2.5-flash` via Google AI Studio free tier.
  2. **Groq** (`GROQ_API_KEY` or comma-separated `GROQ_API_KEYS`) — default `llama-3.3-70b-versatile` via Groq free tier.
  3. **Ollama** (`OLLAMA_BASE_URL`, default `http://127.0.0.1:11434`) — local offline inference fallback.
  4. *(Optional UI Demo Mode)*: An explicit `simulator` dry-run mode can be chosen in the UI to walk through the optimization pipeline before adding a free API key, without affecting the real provider priority.
- **API Key Rotation**: Comma-separated keys (`GEMINI_API_KEYS`, `GROQ_API_KEYS`) rotate round-robin and advance immediately upon HTTP `429`. Keys are never written to logs, SQLite, or API responses.
- **Rate-Limit Queue & Exponential Backoff**: `RateLimitQueue` paces outgoing requests according to `LLM_RPM_LIMIT` and retries `429`/`503`/transient errors with exponential backoff (`baseDelay * 2^attempt` + jitter, honoring `Retry-After`).
- **SQLite Response Cache (`llm_cache`)**: Every LLM call is keyed by SHA-256 of `{ provider, model, systemPrompt, userPrompt, temperature, jsonMode }`. Cache hits return immediately with 0 API calls and increment hit counters.

## 4. Core Optimization Engine (`src/optimizer.mjs` & `src/evaluators.mjs`)
### 4.1 Strict Train / Holdout (OOS) Split
- Uploaded datasets (`JSON` array or `CSV` with `{ id, input, expected }`) are deterministically split into **70% Train** and **30% Holdout (OOS)** using a seeded hash/shuffle.
- Optimization mutations and failure inspection read **exclusively from Train**.
- Holdout rows are strictly isolated from the Optimizer LLM and used solely to compute true out-of-sample **Lift vs Origin**.

### 4.2 Deterministic Evaluators First (`src/evaluators.mjs`)
Hard programmatic gates execute before any LLM judgment:
1. `valid_json`: Strict `JSON.parse()` validation on trimmed output.
2. `schema_match`: Verifies exact required keys and valid enum values (inferred from dataset ground truth or explicitly configured).
3. `no_hallucinated_urls`: Extracts all URLs from output fields and ensures every URL appears verbatim in the input text.
4. `exact_or_regex_match`: Compares expected classification/extraction fields against actual output (exact equality, normalized array comparison, or `/regex/` matching).

Each record across `tries_per_record` evaluations is classified as:
- `always hit` (green) — all tries pass all enabled gates
- `partly hit` (amber) — at least one try passes and at least one fails
- `never hit` (red) — zero tries pass

### 4.3 Iterative Optimization Loop (`Rounds` & `Candidates`)
- **Round 0**: Evaluates the `Origin` prompt on Train and Holdout splits to establish the baseline score.
- **Rounds 1..N**:
  1. Collects the worst-performing `never hit` and `partly hit` cases from **Train only**, including exact gate failures and diffs.
  2. Prompts the Optimizer LLM to synthesize 2–3 distinct improved `Candidate` prompts (`C{r}.1`, `C{r}.2`, `C{r}.3`) with mutation hypotheses.
  3. Evaluates candidates on the Train split.
  4. Promotes the top candidate to `Leader` when it improves over the current Leader.
  5. Evaluates the current Leader on the unseen Holdout split and computes **Lift vs Origin** (Train pp & Holdout pp).

## 5. SQLite Storage (`src/db.mjs` -> `data/localpotter.db`)
Managed via Node.js built-in `node:sqlite` (`DatabaseSync`, WAL mode):
- `campaigns`: Campaign metadata, origin prompt, eval config, provider/model, target rounds, tries, current leader ID, status.
- `dataset_rows`: Row ID, `split` (`train` | `holdout`), `input`, `expected` JSON.
- `rounds`: Round number, status, optimizer notes, train/holdout scores, timestamps.
- `candidates`: Candidate label (`Origin`, `C1.1`, ...), prompt text, rationale, train/holdout accuracy, lift, hit counts, `is_leader`.
- `evaluations`: Granular per-row, per-try results: raw output, parsed JSON, gate results, diff, latency, cached flag, token estimate.
- `llm_cache`: `cache_key` (PK), provider, model, response text, token counts, hit count, timestamps.

## 6. Local Web UI (`http://127.0.0.1:3850`)
Vanilla HTML/CSS/JS frontend (`public/`):
- **Left Sidebar**: `+ New Campaign`, `Compare`, Campaigns list with round progress (`Round X of Y`) and token/cache stats.
- **Top Status Bar**: State, Optimizer engine, Spend (`$0.00` + cache hit %), Rounds, Candidates count, Current Leader, Lift vs Origin (Train & Holdout).
- **Main Tabs**:
  - `Pipeline / Run`: Visual `INPUT -> PROMPT/MODEL -> OUTPUT` flow, hit breakdown (`always hit / partly hit / never hit`), candidate cards, and interactive Step/Run/Stop controls.
  - `Dashboard`: Round-by-round SVG lift chart (Train vs Holdout vs Origin baseline), gate pass-rate breakdown, and candidate leaderboard.
  - `Records`: Filterable call inspector showing input, expected, actual output, failure reasons, and field-level diff.
  - `Export Leader`: Copyable winning prompt with Origin diff and ready-to-use JS/Python/JSON snippets.
