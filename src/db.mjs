import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * LocalPotter SQLite Persistence Layer (`node:sqlite` DatabaseSync).
 * Tables: campaigns, dataset_rows, rounds, candidates, evaluations, llm_cache.
 */
export class LocalPotterDB {
  constructor(dbPath = ':memory:') {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        origin_prompt TEXT NOT NULL,
        eval_config_json TEXT NOT NULL DEFAULT '{}',
        eval_mode TEXT NOT NULL DEFAULT 'structured_json',
        campaign_goal TEXT DEFAULT '',
        rubric_criteria TEXT DEFAULT '[]',
        rubric_locked INTEGER NOT NULL DEFAULT 0,
        target_language TEXT NOT NULL DEFAULT 'auto',
        normalize_text INTEGER NOT NULL DEFAULT 1,
        workspace_id TEXT NOT NULL DEFAULT 'local',
        provider TEXT NOT NULL DEFAULT 'auto',
        model TEXT NOT NULL DEFAULT '',
        target_rounds INTEGER NOT NULL DEFAULT 3,
        candidates_per_round INTEGER NOT NULL DEFAULT 2,
        tries_per_record INTEGER NOT NULL DEFAULT 2,
        split_seed INTEGER NOT NULL DEFAULT 42,
        status TEXT NOT NULL DEFAULT 'idle',
        current_round INTEGER NOT NULL DEFAULT 0,
        leader_candidate_id INTEGER,
        error_message TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS dataset_rows (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        record_id TEXT NOT NULL,
        split TEXT NOT NULL CHECK(split IN ('train', 'holdout')),
        input_text TEXT NOT NULL,
        expected_json TEXT NOT NULL,
        row_index INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_dataset_rows_campaign_split
        ON dataset_rows(campaign_id, split);

      CREATE TABLE IF NOT EXISTS rounds (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        round_number INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        optimizer_notes TEXT DEFAULT '',
        served_providers_json TEXT DEFAULT '[]',
        best_candidate_id INTEGER,
        leader_train_score REAL,
        leader_holdout_score REAL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        completed_at TEXT,
        UNIQUE(campaign_id, round_number)
      );

      CREATE TABLE IF NOT EXISTS candidates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        round_number INTEGER NOT NULL,
        label TEXT NOT NULL,
        prompt_text TEXT NOT NULL,
        rationale TEXT DEFAULT '',
        is_origin INTEGER NOT NULL DEFAULT 0,
        is_leader INTEGER NOT NULL DEFAULT 0,
        train_score REAL,
        holdout_score REAL,
        train_lift REAL DEFAULT 0,
        holdout_lift REAL DEFAULT 0,
        always_hit INTEGER NOT NULL DEFAULT 0,
        partly_hit INTEGER NOT NULL DEFAULT 0,
        never_hit INTEGER NOT NULL DEFAULT 0,
        holdout_always_hit INTEGER NOT NULL DEFAULT 0,
        holdout_partly_hit INTEGER NOT NULL DEFAULT 0,
        holdout_never_hit INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_candidates_campaign_round
        ON candidates(campaign_id, round_number);

      CREATE TABLE IF NOT EXISTS evaluations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        candidate_id INTEGER NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
        row_id INTEGER NOT NULL REFERENCES dataset_rows(id) ON DELETE CASCADE,
        split TEXT NOT NULL CHECK(split IN ('train', 'holdout')),
        try_index INTEGER NOT NULL DEFAULT 1,
        passed INTEGER NOT NULL DEFAULT 0,
        score REAL NOT NULL DEFAULT 0,
        raw_output TEXT DEFAULT '',
        parsed_output_json TEXT,
        gates_json TEXT NOT NULL DEFAULT '{}',
        failure_reasons_json TEXT NOT NULL DEFAULT '[]',
        diff_json TEXT NOT NULL DEFAULT '[]',
        latency_ms INTEGER NOT NULL DEFAULT 0,
        cached INTEGER NOT NULL DEFAULT 0,
        served_provider TEXT DEFAULT '',
        served_model TEXT DEFAULT '',
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_evaluations_candidate_split
        ON evaluations(candidate_id, split);

      CREATE INDEX IF NOT EXISTS idx_evaluations_campaign
        ON evaluations(campaign_id);

      CREATE TABLE IF NOT EXISTS llm_cache (
        cache_key TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        response_text TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        hit_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_hit_at TEXT
      );
    `);

    // Safe forward migrations for existing databases
    this._ensureColumn('campaigns', 'eval_mode', "TEXT NOT NULL DEFAULT 'structured_json'");
    this._ensureColumn('campaigns', 'campaign_goal', "TEXT DEFAULT ''");
    this._ensureColumn('campaigns', 'rubric_criteria', "TEXT DEFAULT '[]'");
    this._ensureColumn('campaigns', 'rubric_locked', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('campaigns', 'target_language', "TEXT NOT NULL DEFAULT 'auto'");
    this._ensureColumn('campaigns', 'normalize_text', 'INTEGER NOT NULL DEFAULT 1');
    this._ensureColumn('campaigns', 'workspace_id', "TEXT NOT NULL DEFAULT 'local'");
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_campaigns_workspace ON campaigns(workspace_id);'
    );

    this._ensureColumn('candidates', 'all_passed_rate', 'REAL');
    this._ensureColumn('candidates', 'holdout_all_passed_rate', 'REAL');
    this._ensureColumn('candidates', 'train_fixed', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('candidates', 'train_regressed', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('candidates', 'holdout_fixed', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('candidates', 'holdout_regressed', 'INTEGER NOT NULL DEFAULT 0');

    this._ensureColumn('evaluations', 'served_provider', "TEXT DEFAULT ''");
    this._ensureColumn('evaluations', 'served_model', "TEXT DEFAULT ''");
    this._ensureColumn('evaluations', 'judge_provider', "TEXT DEFAULT ''");
    this._ensureColumn('evaluations', 'judge_model', "TEXT DEFAULT ''");
    this._ensureColumn('evaluations', 'rubric_results_json', "TEXT DEFAULT '[]'");

    this._ensureColumn('rounds', 'served_providers_json', "TEXT DEFAULT '[]'");
  }

  _ensureColumn(table, column, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  close() {
    this.db.close();
  }

  /**
   * Reset any stale 'running' campaigns or rounds left over from a previous server restart.
   */
  resetStaleRunningStates() {
    const cRes = this.db
      .prepare(
        "UPDATE campaigns SET status = 'stopped', updated_at = datetime('now') WHERE status = 'running'"
      )
      .run();
    const rRes = this.db
      .prepare("UPDATE rounds SET status = 'stopped' WHERE status = 'running'")
      .run();
    return {
      campaignsReset: cRes.changes || 0,
      roundsReset: rRes.changes || 0,
    };
  }

  // ---- LLM CACHE ----

  getCache(cacheKey) {
    const row = this.db
      .prepare('SELECT * FROM llm_cache WHERE cache_key = ?')
      .get(cacheKey);
    if (!row) return null;

    this.db
      .prepare(
        "UPDATE llm_cache SET hit_count = hit_count + 1, last_hit_at = datetime('now') WHERE cache_key = ?"
      )
      .run(cacheKey);

    return {
      ...row,
      hit_count: row.hit_count + 1,
    };
  }

  setCache({ cacheKey, provider, model, responseText, promptTokens = 0, completionTokens = 0 }) {
    this.db
      .prepare(
        `INSERT INTO llm_cache (cache_key, provider, model, response_text, prompt_tokens, completion_tokens)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
           response_text = excluded.response_text,
           prompt_tokens = excluded.prompt_tokens,
           completion_tokens = excluded.completion_tokens,
           last_hit_at = datetime('now')`
      )
      .run(cacheKey, provider, model, responseText, promptTokens, completionTokens);
  }

  getGlobalCacheStats() {
    const cacheRow = this.db
      .prepare(
        `SELECT COUNT(*) AS entries,
                COALESCE(SUM(hit_count), 0) AS total_hits,
                COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS stored_tokens
         FROM llm_cache`
      )
      .get();

    const evalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS total_evals,
                COALESCE(SUM(cached), 0) AS cached_evals,
                COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens
         FROM evaluations`
      )
      .get();

    const totalEvals = evalRow.total_evals || 0;
    const cachedEvals = evalRow.cached_evals || 0;
    const cacheHitPct = totalEvals > 0 ? Math.round((cachedEvals / totalEvals) * 1000) / 10 : 0;

    return {
      entries: cacheRow.entries || 0,
      totalHits: cacheRow.total_hits || 0,
      totalEvals,
      cachedEvals,
      cacheHitPct,
      totalTokens: evalRow.total_tokens || 0,
      spendUsd: 0,
    };
  }

  // ---- CAMPAIGNS ----

  createCampaign({
    name,
    description = '',
    originPrompt,
    evalConfig = {},
    evalMode = 'structured_json',
    campaignGoal = '',
    rubricCriteria = [],
    rubricLocked = false,
    targetLanguage = 'auto',
    normalizeText = true,
    workspaceId = 'local',
    provider = 'auto',
    model = '',
    targetRounds = 3,
    candidatesPerRound = 2,
    triesPerRecord = 1,
    splitSeed = 42,
    rows = [],
  }) {
    const normalizedMode = evalMode === 'rubric_judge' ? 'rubric_judge' : 'structured_json';
    const normalizedCriteria = Array.isArray(rubricCriteria)
      ? rubricCriteria.map((c) => String(c).trim()).filter(Boolean)
      : [];
    const allowedLangs = new Set(['auto', 'ar', 'en', 'fr']);
    const cleanLang = allowedLangs.has(String(targetLanguage || 'auto').toLowerCase())
      ? String(targetLanguage || 'auto').toLowerCase()
      : 'auto';
    const cleanWs = String(workspaceId || 'local').trim() || 'local';

    this.db.exec('BEGIN');
    try {
      const result = this.db
        .prepare(
          `INSERT INTO campaigns (
            name, description, origin_prompt, eval_config_json,
            eval_mode, campaign_goal, rubric_criteria, rubric_locked,
            target_language, normalize_text, workspace_id,
            provider, model, target_rounds, candidates_per_round,
            tries_per_record, split_seed, status, current_round
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 0)`
        )
        .run(
          name,
          description,
          originPrompt,
          JSON.stringify(evalConfig),
          normalizedMode,
          String(campaignGoal || ''),
          JSON.stringify(normalizedCriteria),
          rubricLocked ? 1 : 0,
          cleanLang,
          normalizeText ? 1 : 0,
          cleanWs,
          provider,
          model,
          targetRounds,
          candidatesPerRound,
          triesPerRecord,
          splitSeed
        );

      const campaignId = Number(result.lastInsertRowid);

      const insertRow = this.db.prepare(
        `INSERT INTO dataset_rows (campaign_id, record_id, split, input_text, expected_json, row_index)
         VALUES (?, ?, ?, ?, ?, ?)`
      );

      rows.forEach((r, idx) => {
        const expectedVal = r.expected !== undefined ? r.expected : (r.reference ?? '');
        insertRow.run(
          campaignId,
          String(r.id ?? `row-${idx + 1}`),
          r.split,
          typeof r.input === 'string' ? r.input : JSON.stringify(r.input),
          JSON.stringify(expectedVal),
          idx
        );
      });

      this.db.exec('COMMIT');
      return this.getCampaign(campaignId);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  updateCampaign(campaignId, fields) {
    const allowed = [
      'name',
      'description',
      'status',
      'current_round',
      'leader_candidate_id',
      'provider',
      'model',
      'error_message',
      'eval_config_json',
      'eval_mode',
      'campaign_goal',
      'rubric_criteria',
      'rubric_locked',
      'target_language',
      'normalize_text',
    ];
    const sets = [];
    const values = [];
    for (const [k, v] of Object.entries(fields)) {
      if (allowed.includes(k)) {
        sets.push(`${k} = ?`);
        values.push(v);
      }
    }
    if (sets.length === 0) return;
    sets.push("updated_at = datetime('now')");
    values.push(campaignId);
    this.db
      .prepare(`UPDATE campaigns SET ${sets.join(', ')} WHERE id = ?`)
      .run(...values);
  }

  deleteCampaign(campaignId, workspaceId = null) {
    const res = workspaceId
      ? this.db
          .prepare('DELETE FROM campaigns WHERE id = ? AND workspace_id = ?')
          .run(campaignId, workspaceId)
      : this.db.prepare('DELETE FROM campaigns WHERE id = ?').run(campaignId);
    return res.changes > 0;
  }

  getCampaign(campaignId, workspaceId = null) {
    const row = workspaceId
      ? this.db
          .prepare('SELECT * FROM campaigns WHERE id = ? AND workspace_id = ?')
          .get(campaignId, workspaceId)
      : this.db.prepare('SELECT * FROM campaigns WHERE id = ?').get(campaignId);
    if (!row) return null;
    return this._hydrateCampaignSummary(row);
  }

  listCampaigns(workspaceId = null) {
    const rows = workspaceId
      ? this.db
          .prepare(
            'SELECT * FROM campaigns WHERE workspace_id = ? ORDER BY updated_at DESC, id DESC'
          )
          .all(workspaceId)
      : this.db
          .prepare('SELECT * FROM campaigns ORDER BY updated_at DESC, id DESC')
          .all();
    return rows.map((r) => this._hydrateCampaignSummary(r));
  }

  _hydrateCampaignSummary(row) {
    const splitCounts = this.db
      .prepare(
        `SELECT split, COUNT(*) AS cnt FROM dataset_rows WHERE campaign_id = ? GROUP BY split`
      )
      .all(row.id);

    let trainCount = 0;
    let holdoutCount = 0;
    for (const s of splitCounts) {
      if (s.split === 'train') trainCount = s.cnt;
      if (s.split === 'holdout') holdoutCount = s.cnt;
    }

    const candCount = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM candidates WHERE campaign_id = ?')
      .get(row.id).cnt;

    const evalStats = this.db
      .prepare(
        `SELECT COUNT(*) AS total_evals,
                COALESCE(SUM(cached), 0) AS cached_evals,
                COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total_tokens
         FROM evaluations WHERE campaign_id = ?`
      )
      .get(row.id);

    const origin = this.db
      .prepare('SELECT * FROM candidates WHERE campaign_id = ? AND is_origin = 1 LIMIT 1')
      .get(row.id);

    const leader = row.leader_candidate_id
      ? this.db
          .prepare('SELECT * FROM candidates WHERE id = ?')
          .get(row.leader_candidate_id)
      : origin;

    const totalEvals = evalStats.total_evals || 0;
    const cachedEvals = evalStats.cached_evals || 0;
    const cacheHitPct = totalEvals > 0 ? Math.round((cachedEvals / totalEvals) * 1000) / 10 : 0;

    return {
      ...row,
      eval_mode: row.eval_mode || 'structured_json',
      campaign_goal: row.campaign_goal || '',
      rubric_criteria: safeJsonParse(row.rubric_criteria, []),
      rubric_locked: Boolean(row.rubric_locked),
      target_language: row.target_language || 'auto',
      normalize_text: row.normalize_text === undefined ? true : Boolean(row.normalize_text),
      eval_config: safeJsonParse(row.eval_config_json, {}),
      dataset: {
        total: trainCount + holdoutCount,
        train: trainCount,
        holdout: holdoutCount,
      },
      candidates_count: candCount,
      stats: {
        total_evals: totalEvals,
        cached_evals: cachedEvals,
        cache_hit_pct: cacheHitPct,
        total_tokens: evalStats.total_tokens || 0,
        spend_usd: 0,
      },
      origin: origin ? formatCandidate(origin) : null,
      leader: leader ? formatCandidate(leader) : null,
    };
  }

  getDatasetRows(campaignId, split = null) {
    const stmt = split
      ? this.db.prepare(
          'SELECT * FROM dataset_rows WHERE campaign_id = ? AND split = ? ORDER BY row_index ASC'
        )
      : this.db.prepare(
          'SELECT * FROM dataset_rows WHERE campaign_id = ? ORDER BY row_index ASC'
        );
    const rows = split ? stmt.all(campaignId, split) : stmt.all(campaignId);
    return rows.map((r) => ({
      id: r.id,
      campaign_id: r.campaign_id,
      record_id: r.record_id,
      split: r.split,
      input: r.input_text,
      expected: safeJsonParse(r.expected_json, r.expected_json),
      row_index: r.row_index,
    }));
  }

  // ---- ROUNDS & CANDIDATES ----

  upsertRound({
    campaignId,
    roundNumber,
    status = 'running',
    optimizerNotes = '',
    servedProviders = null,
    bestCandidateId = null,
    leaderTrainScore = null,
    leaderHoldoutScore = null,
    completed = false,
  }) {
    const providersJson =
      servedProviders !== null ? JSON.stringify([...new Set(servedProviders)]) : null;
    this.db
      .prepare(
        `INSERT INTO rounds (
           campaign_id, round_number, status, optimizer_notes, served_providers_json,
           best_candidate_id, leader_train_score, leader_holdout_score, completed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(campaign_id, round_number) DO UPDATE SET
           status = excluded.status,
           optimizer_notes = excluded.optimizer_notes,
           served_providers_json = COALESCE(excluded.served_providers_json, rounds.served_providers_json),
           best_candidate_id = COALESCE(excluded.best_candidate_id, rounds.best_candidate_id),
           leader_train_score = COALESCE(excluded.leader_train_score, rounds.leader_train_score),
           leader_holdout_score = COALESCE(excluded.leader_holdout_score, rounds.leader_holdout_score),
           completed_at = COALESCE(excluded.completed_at, rounds.completed_at)`
      )
      .run(
        campaignId,
        roundNumber,
        status,
        optimizerNotes,
        providersJson,
        bestCandidateId,
        leaderTrainScore,
        leaderHoldoutScore,
        completed ? new Date().toISOString() : null
      );
  }

  getRounds(campaignId) {
    return this.db
      .prepare('SELECT * FROM rounds WHERE campaign_id = ? ORDER BY round_number ASC')
      .all(campaignId)
      .map((r) => ({
        ...r,
        served_providers: safeJsonParse(r.served_providers_json, []),
      }));
  }

  createCandidate({
    campaignId,
    roundNumber,
    label,
    promptText,
    rationale = '',
    isOrigin = false,
    isLeader = false,
  }) {
    const res = this.db
      .prepare(
        `INSERT INTO candidates (
          campaign_id, round_number, label, prompt_text, rationale, is_origin, is_leader
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        campaignId,
        roundNumber,
        label,
        promptText,
        rationale,
        isOrigin ? 1 : 0,
        isLeader ? 1 : 0
      );
    return this.getCandidate(Number(res.lastInsertRowid));
  }

  getCandidate(candidateId) {
    const row = this.db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidateId);
    return row ? formatCandidate(row) : null;
  }

  getCandidates(campaignId) {
    const rows = this.db
      .prepare('SELECT * FROM candidates WHERE campaign_id = ? ORDER BY round_number ASC, id ASC')
      .all(campaignId);
    return rows.map(formatCandidate);
  }

  updateCampaignRubric(campaignId, rubricCriteria, { resetRoundZero = true } = {}) {
    const clean = rubricCriteria.map((c) => String(c).trim()).filter(Boolean);
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          "UPDATE campaigns SET rubric_criteria = ?, updated_at = datetime('now') WHERE id = ?"
        )
        .run(JSON.stringify(clean), campaignId);

      if (resetRoundZero) {
        // Clear pre-Round-1 Origin baseline evaluations so Origin is re-scored on the calibrated rubric
        this.db.prepare('DELETE FROM evaluations WHERE campaign_id = ?').run(campaignId);
        this.db.prepare('DELETE FROM candidates WHERE campaign_id = ?').run(campaignId);
        this.db.prepare('DELETE FROM rounds WHERE campaign_id = ?').run(campaignId);
        this.db
          .prepare(
            "UPDATE campaigns SET leader_candidate_id = NULL, current_round = 0, status = 'idle', updated_at = datetime('now') WHERE id = ?"
          )
          .run(campaignId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getCampaignDetail(campaignId);
  }

  updateCandidateMetrics(candidateId, metrics) {
    const allowed = [
      'train_score',
      'holdout_score',
      'train_lift',
      'holdout_lift',
      'all_passed_rate',
      'holdout_all_passed_rate',
      'train_fixed',
      'train_regressed',
      'holdout_fixed',
      'holdout_regressed',
      'always_hit',
      'partly_hit',
      'never_hit',
      'holdout_always_hit',
      'holdout_partly_hit',
      'holdout_never_hit',
      'is_leader',
    ];
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(metrics)) {
      if (allowed.includes(k)) {
        sets.push(`${k} = ?`);
        vals.push(v);
      }
    }
    if (sets.length === 0) return;
    vals.push(candidateId);
    this.db.prepare(`UPDATE candidates SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }

  setLeader(campaignId, candidateId) {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('UPDATE candidates SET is_leader = 0 WHERE campaign_id = ?')
        .run(campaignId);
      this.db
        .prepare('UPDATE candidates SET is_leader = 1 WHERE id = ?')
        .run(candidateId);
      this.db
        .prepare(
          "UPDATE campaigns SET leader_candidate_id = ?, updated_at = datetime('now') WHERE id = ?"
        )
        .run(candidateId, campaignId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- EVALUATIONS ----

  recordEvaluation({
    campaignId,
    candidateId,
    rowId,
    split,
    tryIndex,
    passed,
    score,
    rawOutput,
    parsedOutput,
    gates,
    failureReasons,
    diff,
    latencyMs = 0,
    cached = false,
    servedProvider = '',
    servedModel = '',
    judgeProvider = '',
    judgeModel = '',
    rubricResults = [],
    promptTokens = 0,
    completionTokens = 0,
  }) {
    this.db
      .prepare(
        `INSERT INTO evaluations (
          campaign_id, candidate_id, row_id, split, try_index,
          passed, score, raw_output, parsed_output_json,
          gates_json, failure_reasons_json, diff_json,
          latency_ms, cached, served_provider, served_model,
          judge_provider, judge_model, rubric_results_json,
          prompt_tokens, completion_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        campaignId,
        candidateId,
        rowId,
        split,
        tryIndex,
        passed ? 1 : 0,
        score,
        rawOutput ?? '',
        parsedOutput !== undefined ? JSON.stringify(parsedOutput) : null,
        JSON.stringify(gates ?? {}),
        JSON.stringify(failureReasons ?? []),
        JSON.stringify(diff ?? []),
        Math.round(latencyMs),
        cached ? 1 : 0,
        servedProvider || '',
        servedModel || '',
        judgeProvider || '',
        judgeModel || '',
        JSON.stringify(rubricResults ?? []),
        promptTokens,
        completionTokens
      );
  }

  getEvaluationsForCandidate(candidateId, split = null) {
    const sql = split
      ? `SELECT e.*, d.record_id, d.input_text, d.expected_json, d.row_index
         FROM evaluations e
         JOIN dataset_rows d ON d.id = e.row_id
         WHERE e.candidate_id = ? AND e.split = ?
         ORDER BY d.row_index ASC, e.try_index ASC`
      : `SELECT e.*, d.record_id, d.input_text, d.expected_json, d.row_index
         FROM evaluations e
         JOIN dataset_rows d ON d.id = e.row_id
         WHERE e.candidate_id = ?
         ORDER BY d.row_index ASC, e.try_index ASC`;

    const rows = split
      ? this.db.prepare(sql).all(candidateId, split)
      : this.db.prepare(sql).all(candidateId);

    return rows.map((r) => ({
      id: r.id,
      campaign_id: r.campaign_id,
      candidate_id: r.candidate_id,
      row_id: r.row_id,
      record_id: r.record_id,
      split: r.split,
      try_index: r.try_index,
      passed: Boolean(r.passed),
      score: r.score,
      input: r.input_text,
      expected: safeJsonParse(r.expected_json, r.expected_json),
      raw_output: r.raw_output,
      parsed_output: r.parsed_output_json ? safeJsonParse(r.parsed_output_json, null) : null,
      gates: safeJsonParse(r.gates_json, {}),
      failure_reasons: safeJsonParse(r.failure_reasons_json, []),
      diff: safeJsonParse(r.diff_json, []),
      latency_ms: r.latency_ms,
      cached: Boolean(r.cached),
      served_provider: r.served_provider || '',
      served_model: r.served_model || '',
      judge_provider: r.judge_provider || '',
      judge_model: r.judge_model || '',
      rubric_results: safeJsonParse(r.rubric_results_json, []),
      prompt_tokens: r.prompt_tokens,
      completion_tokens: r.completion_tokens,
      created_at: r.created_at,
    }));
  }

  getRubricBreakdown(candidateId, split = null) {
    const evals = this.getEvaluationsForCandidate(candidateId, split);
    const map = new Map();
    for (const ev of evals) {
      for (const item of ev.rubric_results || []) {
        const key = String(item.criterion || '').trim();
        if (!key) continue;
        if (!map.has(key)) map.set(key, { passed: 0, total: 0, rate: 0 });
        const stat = map.get(key);
        stat.total += 1;
        if (item.pass) stat.passed += 1;
      }
    }
    const out = {};
    for (const [k, stat] of map.entries()) {
      stat.rate = stat.total > 0 ? Math.round((stat.passed / stat.total) * 1000) / 10 : 0;
      out[k] = stat;
    }
    return out;
  }

  getGateBreakdown(candidateId, split = null) {
    const evals = this.getEvaluationsForCandidate(candidateId, split);
    const gateNames = ['valid_json', 'schema_match', 'no_hallucinated_urls', 'exact_or_regex_match'];
    const totals = {};
    for (const g of gateNames) {
      totals[g] = { passed: 0, total: 0, rate: 0 };
    }
    for (const ev of evals) {
      for (const g of gateNames) {
        if (ev.gates && ev.gates[g] && !ev.gates[g].skipped) {
          totals[g].total += 1;
          if (ev.gates[g].passed) totals[g].passed += 1;
        }
      }
    }
    for (const g of gateNames) {
      totals[g].rate =
        totals[g].total > 0
          ? Math.round((totals[g].passed / totals[g].total) * 1000) / 10
          : 0;
    }
    return totals;
  }

  getPrimaryModelForCandidate(candidateId) {
    if (!candidateId) return null;
    const row = this.db
      .prepare(
        `SELECT served_provider, served_model, COUNT(*) AS cnt
         FROM evaluations
         WHERE candidate_id = ? AND served_model != ''
         GROUP BY served_provider, served_model
         ORDER BY cnt DESC
         LIMIT 1`
      )
      .get(candidateId);
    if (!row) return null;
    return {
      provider: row.served_provider || '',
      model: row.served_model || '',
      label: row.served_provider ? `${row.served_provider}:${row.served_model}` : row.served_model,
    };
  }

  getCampaignDetail(campaignId, workspaceId = null) {
    const campaign = this.getCampaign(campaignId, workspaceId);
    if (!campaign) return null;
    const rounds = this.getRounds(campaignId);
    const rawCandidates = this.getCandidates(campaignId);
    const originModelInfo = campaign.origin
      ? this.getPrimaryModelForCandidate(campaign.origin.id)
      : null;
    const candidates = rawCandidates.map((cand) => {
      const candModelInfo = this.getPrimaryModelForCandidate(cand.id);
      const shifted = Boolean(
        !cand.is_origin &&
          originModelInfo &&
          candModelInfo &&
          originModelInfo.label !== candModelInfo.label
      );
      return {
        ...cand,
        primary_model: candModelInfo?.label || '',
        model_shift: {
          shifted,
          originModel: originModelInfo?.label || '',
          candidateModel: candModelInfo?.label || '',
        },
      };
    });
    const leaderId = campaign.leader?.id || campaign.origin?.id || null;
    const gateBreakdown =
      leaderId && campaign.eval_mode === 'rubric_judge'
        ? this.getRubricBreakdown(leaderId)
        : leaderId
          ? this.getGateBreakdown(leaderId)
          : {};
    return {
      ...campaign,
      origin_model: originModelInfo?.label || '',
      rounds,
      candidates,
      gate_breakdown: gateBreakdown,
    };
  }
}

function formatCandidate(c) {
  return {
    ...c,
    is_origin: Boolean(c.is_origin),
    is_leader: Boolean(c.is_leader),
  };
}

function safeJsonParse(str, fallback) {
  if (typeof str !== 'string') return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}
