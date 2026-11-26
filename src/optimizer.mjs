import {
  classifyRecordTries,
  detectLanguage,
  evaluateOutput,
  inferEvalConfig,
  resolveTargetLanguage,
} from './evaluators.mjs';
import { evaluateWithRubric } from './judge.mjs';

export { detectLanguage, resolveTargetLanguage };

/**
 * Build an explicit Language Lock directive so mutated prompts NEVER drift into another language.
 */
export function buildLanguageLockDirective(targetLanguage = 'en') {
  const lang = String(targetLanguage || 'en').toLowerCase();
  if (lang === 'ar') {
    return 'STRICT LANGUAGE LOCK (ARABIC / العربية): Every generated candidate prompt MUST be written strictly in natural Arabic (العربية). NEVER translate an Arabic prompt into English or another language. Keep JSON wrapper keys ("notes", "candidates", "rationale", "prompt") in English.';
  }
  if (lang === 'fr') {
    return 'STRICT LANGUAGE LOCK (FRENCH / FRANÇAIS): Every generated candidate prompt MUST be written strictly in natural French (Français). NEVER translate a French prompt into English or another language. Keep JSON wrapper keys ("notes", "candidates", "rationale", "prompt") in English.';
  }
  return 'STRICT LANGUAGE LOCK (ENGLISH): Every generated candidate prompt MUST be written strictly in English.';
}

/**
 * Compare a candidate's primary generator model against Origin's primary generator model.
 */
export function detectModelShift(originEvals = [], candidateEvals = []) {
  const primaryOf = (evals) => {
    const counts = new Map();
    for (const ev of evals) {
      const model = String(ev.served_model || ev.servedModel || '').trim();
      const prov = String(ev.served_provider || ev.servedProvider || '').trim();
      if (!model && !prov) continue;
      const key = prov && model ? `${prov}:${model}` : (model || prov);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let best = '';
    let max = 0;
    for (const [k, c] of counts.entries()) {
      if (c > max) {
        best = k;
        max = c;
      }
    }
    return best;
  };

  const originModel = primaryOf(originEvals);
  const candidateModel = primaryOf(candidateEvals);
  const shifted = Boolean(originModel && candidateModel && originModel !== candidateModel);
  return { shifted, originModel, candidateModel };
}

/**
 * Parse JSON, JSONL, or CSV datasets of `{ id, input, expected }` (or `{ id, input, reference? }` in rubric_judge mode).
 */
export function parseDataset(rawInput, format = 'auto', { evalMode = 'structured_json' } = {}) {
  const isRubric = evalMode === 'rubric_judge';
  if (Array.isArray(rawInput)) {
    return normalizeRows(rawInput, { isRubric });
  }
  const text = String(rawInput ?? '').trim();
  if (!text) {
    throw new Error('Dataset is empty.');
  }

  const fmt = format === 'auto' ? detectFormat(text) : format.toLowerCase();

  if (fmt === 'json') {
    const parsed = JSON.parse(text);
    const arr = Array.isArray(parsed) ? parsed : parsed.records || parsed.rows || parsed.data;
    if (!Array.isArray(arr)) {
      throw new Error(
        isRubric
          ? 'JSON dataset must be an array of { id, input, reference? } objects.'
          : 'JSON dataset must be an array of { id, input, expected } objects.'
      );
    }
    return normalizeRows(arr, { isRubric });
  }

  if (fmt === 'jsonl') {
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const arr = lines.map((l) => JSON.parse(l));
    return normalizeRows(arr, { isRubric });
  }

  if (fmt === 'csv') {
    const rows = parseCsv(text);
    if (rows.length < 2) {
      throw new Error('CSV dataset must include a header row and at least one data row.');
    }
    const headers = rows[0].map((h) => h.trim().toLowerCase());
    const idIdx = headers.indexOf('id');
    const inputIdx = headers.indexOf('input');
    const expectedIdx = headers.indexOf('expected');
    const referenceIdx = headers.indexOf('reference');
    if (inputIdx === -1 || (!isRubric && expectedIdx === -1)) {
      throw new Error(
        isRubric
          ? 'CSV dataset must have an "input" column (optional "id", "reference").'
          : 'CSV dataset must have "input" and "expected" columns (optional "id").'
      );
    }

    const objects = [];
    for (let i = 1; i < rows.length; i++) {
      const cols = rows[i];
      if (cols.every((c) => !String(c).trim())) continue;
      const rawExpected =
        expectedIdx >= 0
          ? cols[expectedIdx] ?? ''
          : referenceIdx >= 0
            ? cols[referenceIdx] ?? ''
            : '';
      let expected = rawExpected;
      if (!isRubric) {
        try {
          expected = JSON.parse(rawExpected);
        } catch {
          // Keep string expected if not JSON
        }
      }
      objects.push({
        id: idIdx >= 0 && cols[idIdx] ? cols[idIdx].trim() : `row-${i}`,
        input: cols[inputIdx] ?? '',
        expected,
        reference: referenceIdx >= 0 ? cols[referenceIdx] ?? '' : '',
      });
    }
    return normalizeRows(objects, { isRubric });
  }

  throw new Error(`Unsupported dataset format: ${fmt}`);
}

function detectFormat(text) {
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      JSON.parse(text);
      return 'json';
    } catch {
      return 'jsonl';
    }
  }
  return 'csv';
}

function normalizeRows(arr, { isRubric = false } = {}) {
  if (!Array.isArray(arr) || arr.length < 2) {
    throw new Error('Dataset must contain at least 2 records so Train and Holdout splits are non-empty.');
  }
  return arr.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Dataset record at index ${idx} must be an object.`);
    }
    if (item.input === undefined || String(item.input).trim() === '') {
      throw new Error(`Dataset record at index ${idx} is missing "input".`);
    }
    if (!isRubric && item.expected === undefined) {
      throw new Error(`Dataset record at index ${idx} is missing "input" or "expected".`);
    }
    const expected =
      item.expected !== undefined ? item.expected : (item.reference ?? '');
    return {
      id: String(item.id ?? `rec-${idx + 1}`),
      input: typeof item.input === 'string' ? item.input : JSON.stringify(item.input),
      expected,
      reference: typeof item.reference === 'string' ? item.reference : '',
    };
  });
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Deterministic 70% Train / 30% Holdout (OOS) split.
 * Uses FNV-1a hash + Mulberry32 seeded Fisher-Yates shuffle for strict reproducibility
 * and zero data leakage between Train and Holdout.
 */
export function deterministicSplit(rows, { trainRatio = 0.7, seed = 42 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { train: [], holdout: [], combined: [] };
  }

  // Sort copies deterministically by canonical id first so input ordering does not leak
  const indexed = rows.map((row, idx) => ({
    ...row,
    _sortKey: `${row.id ?? idx}::${idx}`,
  }));

  const rng = mulberry32(fnv1a32(`localpotter-split:${seed}:${rows.length}`));
  const shuffled = [...indexed];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  let trainCount = Math.round(shuffled.length * trainRatio);
  if (shuffled.length >= 2) {
    trainCount = Math.max(1, Math.min(shuffled.length - 1, trainCount));
  }

  const train = shuffled.slice(0, trainCount).map(({ _sortKey, ...r }) => ({
    ...r,
    split: 'train',
  }));
  const holdout = shuffled.slice(trainCount).map(({ _sortKey, ...r }) => ({
    ...r,
    split: 'holdout',
  }));

  return {
    train,
    holdout,
    combined: [...train, ...holdout],
  };
}

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build the Optimizer meta-prompt strictly using Train split failure cases only.
 */
export function buildOptimizerMetaPrompt({
  currentLeaderPrompt,
  trainFailures,
  evalConfig,
  roundNumber,
  candidatesPerRound = 2,
  priorNotes = [],
  targetLanguage = 'en',
}) {
  const failureSummaries = trainFailures.slice(0, 6).map((f, idx) => ({
    case: idx + 1,
    record_id: f.record_id,
    hit_status: f.hitStatus,
    input: f.input,
    expected: f.expected,
    actual_output: f.sampleRawOutput,
    failure_reasons: f.failureReasons.slice(0, 4),
    mismatched_fields: f.diff.filter((d) => !d.match),
  }));

  const langLock = buildLanguageLockDirective(targetLanguage);

  const systemPrompt = [
    'You are an expert Automated Prompt Optimization Engine. Your job is to diagnose failure cases on a training dataset and synthesize strictly improved candidate system prompts. Always return valid raw JSON with NO markdown code fences.',
    langLock,
  ].join('\n');

  const userPrompt = [
    `Optimization Round ${roundNumber}`,
    langLock,
    `Generate exactly ${candidatesPerRound} distinct, meaningfully improved candidate system prompts that fix the observed Train split failures without overfitting to specific record IDs.`,
    '',
    '=== CURRENT LEADER PROMPT ===',
    currentLeaderPrompt,
    '',
    '=== DETERMINISTIC EVALUATION GATES ===',
    JSON.stringify(
      {
        expectJson: evalConfig.expectJson,
        strictKeys: evalConfig.strictKeys,
        requiredKeys: evalConfig.requiredKeys,
        enums: evalConfig.enums,
        types: evalConfig.types,
        no_hallucinated_urls: 'Every URL in the output MUST appear verbatim in the input text.',
      },
      null,
      2
    ),
    '',
    priorNotes.length > 0
      ? `=== PRIOR ROUND NOTES ===\n${priorNotes.map((n, i) => `Round ${i + 1}: ${n}`).join('\n')}\n`
      : '',
    '=== WORST-PERFORMING TRAIN SPLIT FAILURES (NEVER HIT / PARTLY HIT) ===',
    JSON.stringify(failureSummaries, null, 2),
    '',
    '=== OUTPUT FORMAT (STRICT RAW JSON ONLY) ===',
    JSON.stringify(
      {
        notes: 'Brief 1-2 sentence diagnosis of root failure patterns across Train cases',
        candidates: [
          {
            rationale: 'What specific hypothesis/fix this candidate tests',
            prompt: 'Complete replacement system prompt ready for evaluation',
          },
        ],
      },
      null,
      2
    ),
  ].join('\n');

  return { systemPrompt, userPrompt };
}

/**
 * Parse candidate proposals returned by the Optimizer LLM.
 */
export function parseCandidateProposals(rawText, fallbackPrompt, desiredCount = 2) {
  const trimmed = String(rawText ?? '').trim();
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed = null;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(stripped.slice(start, end + 1));
      } catch {
        parsed = null;
      }
    }
  }

  const notes = parsed?.notes || 'Generated candidate prompt variations from Train failure diagnostics.';
  const rawCands = Array.isArray(parsed?.candidates) ? parsed.candidates : [];

  const cleaned = rawCands
    .filter((c) => c && typeof c.prompt === 'string' && c.prompt.trim().length > 10)
    .slice(0, desiredCount)
    .map((c, idx) => ({
      rationale: String(c.rationale || `Candidate mutation #${idx + 1}`).trim(),
      prompt: c.prompt.trim(),
    }));

  while (cleaned.length < desiredCount) {
    cleaned.push({
      rationale: `Fallback structured constraint refinement #${cleaned.length + 1}`,
      prompt: `${fallbackPrompt}\n\nSTRICT CONSTRAINTS:\n- Output ONLY valid raw JSON (no markdown fences or commentary).\n- Include exact required keys and valid enum values only.\n- Never fabricate URLs; copy URLs verbatim from the input or emit [].`,
    });
  }

  return { notes, candidates: cleaned };
}

/**
 * Anti-bloat length ceiling check for open-text surgical prompt mutations:
 * candidate.length <= Math.max(origin.length * 1.5, origin.length + 350)
 */
export function checkAntiBloat(candidatePrompt, originPrompt) {
  const originLen = String(originPrompt || '').length;
  const candLen = String(candidatePrompt || '').length;
  const maxAllowedLength = Math.max(Math.round(originLen * 1.5), originLen + 350);
  const excess = Math.max(0, candLen - maxAllowedLength);
  const bloated = candLen > maxAllowedLength;
  const penaltyPct = bloated ? Math.min(25, Math.round((excess / 25) * 10) / 10) : 0;
  return {
    bloated,
    length: candLen,
    originLength: originLen,
    maxAllowedLength,
    excess,
    penaltyPct,
  };
}

/**
 * Compute +Fixed / -Regressed record counts for a candidate compared against Origin on the same split.
 */
export function computeFixedRegressed(originEvals = [], candidateEvals = []) {
  const meanByRow = (evals) => {
    const sums = new Map();
    const counts = new Map();
    for (const ev of evals) {
      const k = ev.row_id ?? ev.record_id;
      const val = typeof ev.score === 'number' ? ev.score : (ev.passed ? 1 : 0);
      sums.set(k, (sums.get(k) || 0) + val);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const means = new Map();
    for (const [k, s] of sums.entries()) {
      means.set(k, s / counts.get(k));
    }
    return means;
  };

  const originMap = meanByRow(originEvals);
  const candMap = meanByRow(candidateEvals);
  let fixed = 0;
  let regressed = 0;
  let unchanged = 0;

  for (const [rowKey, candScore] of candMap.entries()) {
    if (!originMap.has(rowKey)) continue;
    const origScore = originMap.get(rowKey);
    if (candScore > origScore + 1e-6) {
      fixed += 1;
    } else if (candScore < origScore - 1e-6) {
      regressed += 1;
    } else {
      unchanged += 1;
    }
  }

  return { fixed, regressed, unchanged };
}

/**
 * Aggregate the most frequently failing criteria and concise judge reasons strictly across Train records.
 */
export function aggregateRubricFailures(trainRecordSummaries = []) {
  const stats = new Map();
  for (const rec of trainRecordSummaries) {
    // Enforce zero Holdout leakage defensively
    if (rec.split && rec.split !== 'train') continue;
    for (const item of rec.rubricResults || []) {
      if (item.pass) continue;
      const key = String(item.criterion || '').trim();
      if (!key) continue;
      if (!stats.has(key)) {
        stats.set(key, { criterion: key, failCount: 0, sampleReasons: [] });
      }
      const entry = stats.get(key);
      entry.failCount += 1;
      if (item.reason && entry.sampleReasons.length < 3 && !entry.sampleReasons.includes(item.reason)) {
        entry.sampleReasons.push(item.reason);
      }
    }
  }
  return [...stats.values()].sort((a, b) => b.failCount - a.failCount);
}

/**
 * Build the SURGICAL ANTI-BLOAT Optimizer meta-prompt for rubric_judge mode (Train split ONLY).
 */
export function buildRubricOptimizerMetaPrompt({
  currentLeaderPrompt,
  originPrompt,
  campaignGoal = '',
  rubricCriteria = [],
  trainFailurePatterns = [],
  trainFailures = [],
  roundNumber,
  candidatesPerRound = 2,
  priorNotes = [],
  targetLanguage = 'en',
}) {
  const bloatSpec = checkAntiBloat(currentLeaderPrompt, originPrompt);
  const langLock = buildLanguageLockDirective(targetLanguage);

  // Strictly include Train-only records
  const safeTrainCases = trainFailures
    .filter((f) => !f.split || f.split === 'train')
    .slice(0, 5)
    .map((f, idx) => ({
      case: idx + 1,
      record_id: f.record_id,
      score: `${f.passedCriteriaCount ?? 0}/${f.totalCriteriaCount ?? rubricCriteria.length}`,
      input: String(f.input || '').slice(0, 350),
      actual_output: String(f.sampleRawOutput || '').slice(0, 450),
      failed_criteria: (f.rubricResults || [])
        .filter((r) => !r.pass)
        .map((r) => ({ criterion: r.criterion, reason: r.reason })),
    }));

  const systemPrompt = [
    'You are an expert Automated Prompt Optimization Engine using SURGICAL ANTI-BLOAT prompt refinement. Diagnose Train split rubric failures and make targeted, concise surgical edits to fix the highest-frequency failing criteria WITHOUT bloating the prompt or overfitting to specific examples. Return strict raw JSON with NO markdown fences.',
    langLock,
  ].join('\n');

  const userPrompt = [
    `Optimization Round ${roundNumber} — SURGICAL ANTI-BLOAT RUBRIC MUTATOR`,
    langLock,
    `Generate exactly ${candidatesPerRound} distinct, surgically refined candidate system prompts.`,
    `LENGTH CEILING: Each candidate prompt MUST stay concise and MUST NOT exceed ${bloatSpec.maxAllowedLength} characters (Origin length: ${bloatSpec.originLength} chars). Replace or tighten weak phrasing instead of appending walls of rules.`,
    '',
    campaignGoal ? `=== CAMPAIGN GOAL ===\n${campaignGoal}\n` : '',
    '=== FROZEN BINARY RUBRIC CRITERIA ===',
    rubricCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n'),
    '',
    '=== CURRENT LEADER PROMPT ===',
    currentLeaderPrompt,
    '',
    priorNotes.length > 0
      ? `=== PRIOR ROUND NOTES ===\n${priorNotes.map((n, i) => `Round ${i + 1}: ${n}`).join('\n')}\n`
      : '',
    '=== AGGREGATED TRAIN FAILURE PATTERNS (MOST FREQUENT FIRST) ===',
    JSON.stringify(trainFailurePatterns, null, 2),
    '',
    '=== SAMPLE TRAIN FAILURE CASES (TRAIN SPLIT ONLY) ===',
    JSON.stringify(safeTrainCases, null, 2),
    '',
    '=== OUTPUT FORMAT (STRICT RAW JSON ONLY) ===',
    JSON.stringify(
      {
        notes: 'Concise 1-2 sentence diagnosis of top failing rubric criteria across Train cases',
        candidates: [
          {
            rationale: 'What surgical edit was made and which failing criterion it targets',
            prompt: 'Complete replacement system prompt within length ceiling',
          },
        ],
      },
      null,
      2
    ),
  ].join('\n');

  return { systemPrompt, userPrompt };
}

/**
 * Aggregate per-record multi-try evaluations into accuracy/fractional score & hit buckets.
 */
export function summarizeEvaluations(evalRows, { evalMode = 'structured_json' } = {}) {
  const isRubric = evalMode === 'rubric_judge';
  const byRecord = new Map();
  for (const ev of evalRows) {
    if (!byRecord.has(ev.row_id)) {
      byRecord.set(ev.row_id, []);
    }
    byRecord.get(ev.row_id).push(ev);
  }

  let alwaysHit = 0;
  let partlyHit = 0;
  let neverHit = 0;
  let totalTries = 0;
  let passedTries = 0;
  let scoreSum = 0;
  const recordSummaries = [];

  for (const [rowId, tries] of byRecord.entries()) {
    let hitStatus;
    if (isRubric) {
      const allFull = tries.every((t) => Boolean(t.passed) || (typeof t.score === 'number' && t.score >= 1));
      const allZero = tries.every((t) => !t.passed && (typeof t.score !== 'number' || t.score <= 0));
      hitStatus = allFull ? 'always hit' : allZero ? 'never hit' : 'partly hit';
    } else {
      hitStatus = classifyRecordTries(tries);
    }

    if (hitStatus === 'always hit') alwaysHit += 1;
    else if (hitStatus === 'partly hit') partlyHit += 1;
    else neverHit += 1;

    const passCount = tries.filter((t) => t.passed).length;
    const rowScoreSum = tries.reduce(
      (acc, t) => acc + (typeof t.score === 'number' ? t.score : (t.passed ? 1 : 0)),
      0
    );
    totalTries += tries.length;
    passedTries += passCount;
    scoreSum += rowScoreSum;

    const worstTry = [...tries].sort((a, b) => (a.score ?? 0) - (b.score ?? 0))[0] || tries[0];
    const servedSources = [
      ...new Set(
        tries.map((t) => (t.cached ? 'cache' : t.served_provider || 'unknown'))
      ),
    ];
    const rubricResults = Array.isArray(worstTry.rubric_results) ? worstTry.rubric_results : [];
    const passedCriteriaCount = rubricResults.filter((r) => r.pass).length;
    const totalCriteriaCount = rubricResults.length;

    recordSummaries.push({
      row_id: rowId,
      record_id: worstTry.record_id,
      split: worstTry.split,
      input: worstTry.input,
      expected: worstTry.expected,
      hitStatus,
      passRate: tries.length > 0 ? passCount / tries.length : 0,
      meanScore: tries.length > 0 ? Math.round((rowScoreSum / tries.length) * 10000) / 10000 : 0,
      passedCriteriaCount,
      totalCriteriaCount,
      rubricResults,
      judgeProvider: worstTry.judge_provider || '',
      judgeModel: worstTry.judge_model || '',
      sampleRawOutput: worstTry.raw_output,
      servedProvider: worstTry.cached ? 'cache' : worstTry.served_provider || '',
      servedModel: worstTry.served_model || '',
      servedSources,
      failureReasons: worstTry.failure_reasons || [],
      diff: worstTry.diff || [],
      tries,
    });
  }

  const allPassedPct =
    totalTries > 0 ? Math.round((passedTries / totalTries) * 1000) / 10 : 0;
  const meanScorePct =
    totalTries > 0 ? Math.round((scoreSum / totalTries) * 1000) / 10 : 0;

  // In structured_json mode, primary accuracyPct = exact pass rate (unchanged).
  // In rubric_judge mode, primary accuracyPct = mean fractional score (0..100%).
  const accuracyPct = isRubric ? meanScorePct : allPassedPct;

  return {
    accuracyPct,
    meanScorePct,
    allPassedPct,
    alwaysHit,
    partlyHit,
    neverHit,
    recordCount: byRecord.size,
    recordSummaries,
  };
}

/**
 * Iterative Prompt Optimization Engine.
 */
export class PromptOptimizer {
  constructor({ db, llm, onEvent = () => {}, concurrency = null }) {
    this.db = db;
    this.llm = llm;
    this.onEvent = onEvent;
    this.concurrency = Math.max(
      1,
      Number(concurrency ?? llm?.config?.rateLimit?.concurrency ?? 3)
    );
    this._running = new Map(); // campaignId -> { abort: boolean }
    this._progress = new Map(); // campaignId -> live progress object
  }

  isRunning(campaignId) {
    return this._running.has(Number(campaignId));
  }

  getProgress(campaignId) {
    return this._progress.get(Number(campaignId)) || null;
  }

  stop(campaignId) {
    const state = this._running.get(Number(campaignId));
    if (state) {
      state.abort = true;
      return true;
    }
    return false;
  }

  /**
   * Create a new campaign from a raw dataset (JSON/CSV) with automatic 70/30 split & inferred eval config.
   */
  createCampaignFromDataset({
    name,
    description = '',
    originPrompt,
    dataset,
    datasetFormat = 'auto',
    evalConfig = null,
    evalMode = 'structured_json',
    campaignGoal = '',
    rubricCriteria = [],
    targetLanguage = 'auto',
    normalizeText = true,
    workspaceId = 'local',
    provider = 'auto',
    model = '',
    targetRounds = 3,
    candidatesPerRound = 2,
    triesPerRecord = 1,
    splitSeed = 42,
  }) {
    const normalizedMode = evalMode === 'rubric_judge' ? 'rubric_judge' : 'structured_json';
    const cleanCriteria = Array.isArray(rubricCriteria)
      ? rubricCriteria.map((c) => String(c).trim()).filter(Boolean)
      : [];

    if (normalizedMode === 'rubric_judge' && cleanCriteria.length === 0) {
      throw new Error('Open-Text Rubric mode requires at least 1 binary rubric criterion.');
    }

    const parsedRows = parseDataset(dataset, datasetFormat, { evalMode: normalizedMode });
    const { combined } = deterministicSplit(parsedRows, {
      trainRatio: 0.7,
      seed: Number(splitSeed) || 42,
    });

    const mergedConfig =
      normalizedMode === 'rubric_judge'
        ? { evalMode: 'rubric_judge', ...(evalConfig || {}) }
        : evalConfig
          ? { ...inferEvalConfig(parsedRows), ...evalConfig }
          : inferEvalConfig(parsedRows);

    return this.db.createCampaign({
      name: String(name || 'Untitled Campaign').trim(),
      description: String(description || '').trim(),
      originPrompt: String(originPrompt || '').trim(),
      evalConfig: mergedConfig,
      evalMode: normalizedMode,
      campaignGoal: String(campaignGoal || '').trim(),
      rubricCriteria: cleanCriteria,
      rubricLocked: false,
      targetLanguage: String(targetLanguage || 'auto').toLowerCase(),
      normalizeText: normalizeText !== false,
      workspaceId: String(workspaceId || 'local'),
      provider,
      model,
      targetRounds: Math.max(1, Math.min(10, Number(targetRounds) || 3)),
      candidatesPerRound: Math.max(1, Math.min(5, Number(candidatesPerRound) || 2)),
      triesPerRecord: Math.max(1, Math.min(5, Number(triesPerRecord) || 1)),
      splitSeed: Number(splitSeed) || 42,
      rows: combined,
    });
  }

  /**
   * Run either a single next round (`mode: 'step'`) or all remaining rounds (`mode: 'all'`).
   */
  async run(campaignId, { mode = 'all', byokKeys = null, workspaceScope = '' } = {}) {
    const id = Number(campaignId);
    if (this._running.has(id)) {
      throw new Error(`Campaign #${id} is already running.`);
    }

    const campaign = this.db.getCampaign(id);
    if (!campaign) {
      throw new Error(`Campaign #${id} not found.`);
    }

    const state = { abort: false, byokKeys, workspaceScope };
    this._running.set(id, state);
    this.db.updateCampaign(id, { status: 'running', error_message: '' });
    this._emit(id, 'campaign_started', { mode });

    try {
      const existingCandidates = this.db.getCandidates(id);
      const hasOrigin = existingCandidates.some((c) => c.is_origin);

      // Round 0: Evaluate Origin baseline on Train & Holdout
      if (!hasOrigin) {
        await this._runOriginRound(id, state);
        if (state.abort) {
          this.db.updateCampaign(id, { status: 'paused' });
          return this.db.getCampaignDetail(id);
        }
        if (mode === 'step') {
          this.db.updateCampaign(id, { status: 'idle' });
          return this.db.getCampaignDetail(id);
        }
      }

      // Rounds 1..target_rounds
      while (!state.abort) {
        const latest = this.db.getCampaign(id);
        const nextRound = latest.current_round + 1;
        if (nextRound > latest.target_rounds) {
          break;
        }

        await this._runOptimizationRound(id, nextRound, state);

        if (state.abort) {
          this.db.updateCampaign(id, { status: 'paused' });
          return this.db.getCampaignDetail(id);
        }
        if (mode === 'step') {
          const afterStep = this.db.getCampaign(id);
          const done = afterStep.current_round >= afterStep.target_rounds;
          this.db.updateCampaign(id, { status: done ? 'completed' : 'idle' });
          return this.db.getCampaignDetail(id);
        }
      }

      const finalCampaign = this.db.getCampaign(id);
      const isComplete = finalCampaign.current_round >= finalCampaign.target_rounds;
      this.db.updateCampaign(id, { status: isComplete ? 'completed' : 'idle' });
      this._emit(id, 'campaign_finished', { status: isComplete ? 'completed' : 'idle' });
      return this.db.getCampaignDetail(id);
    } catch (err) {
      // Mark any in-progress round as error so badges never stay stuck on 'running'
      const rounds = this.db.getRounds(id);
      for (const r of rounds) {
        if (r.status === 'running') {
          this.db.upsertRound({
            campaignId: id,
            roundNumber: r.round_number,
            status: 'error',
            optimizerNotes: `Round ${r.round_number} failed: ${err.message || 'Optimization error'}`,
          });
        }
      }
      this.db.updateCampaign(id, {
        status: 'error',
        error_message: err.message || 'Optimization failed',
      });
      this._emit(id, 'campaign_error', { error: err.message });
      throw err;
    } finally {
      this._running.delete(id);
      this._progress.delete(id);
    }
  }

  async _runOriginRound(campaignId, state) {
    const campaign = this.db.getCampaign(campaignId);
    this.db.upsertRound({
      campaignId,
      roundNumber: 0,
      status: 'running',
      optimizerNotes: 'Evaluating Origin baseline prompt on Train & Holdout splits.',
    });
    this._emit(campaignId, 'round_started', { round: 0, label: 'Origin' });

    const origin = this.db.createCandidate({
      campaignId,
      roundNumber: 0,
      label: 'Origin',
      promptText: campaign.origin_prompt,
      rationale: 'Initial baseline prompt supplied by user.',
      isOrigin: true,
      isLeader: true,
    });

    const servedSet = new Set();
    const trainSummary = await this._evaluateCandidateOnSplit(
      campaign,
      origin,
      'train',
      state,
      servedSet
    );
    if (state.abort) return;
    const holdoutSummary = await this._evaluateCandidateOnSplit(
      campaign,
      origin,
      'holdout',
      state,
      servedSet
    );
    if (state.abort) return;

    this.db.updateCandidateMetrics(origin.id, {
      train_score: trainSummary.accuracyPct,
      holdout_score: holdoutSummary.accuracyPct,
      train_lift: 0,
      holdout_lift: 0,
      all_passed_rate: trainSummary.allPassedPct,
      holdout_all_passed_rate: holdoutSummary.allPassedPct,
      train_fixed: 0,
      train_regressed: 0,
      holdout_fixed: 0,
      holdout_regressed: 0,
      always_hit: trainSummary.alwaysHit,
      partly_hit: trainSummary.partlyHit,
      never_hit: trainSummary.neverHit,
      holdout_always_hit: holdoutSummary.alwaysHit,
      holdout_partly_hit: holdoutSummary.partlyHit,
      holdout_never_hit: holdoutSummary.neverHit,
    });

    this.db.setLeader(campaignId, origin.id);
    this.db.upsertRound({
      campaignId,
      roundNumber: 0,
      status: 'completed',
      optimizerNotes: `Origin baseline established: Train ${trainSummary.accuracyPct}% | Holdout (OOS) ${holdoutSummary.accuracyPct}%.`,
      servedProviders: [...servedSet],
      bestCandidateId: origin.id,
      leaderTrainScore: trainSummary.accuracyPct,
      leaderHoldoutScore: holdoutSummary.accuracyPct,
      completed: true,
    });
    this.db.updateCampaign(campaignId, { current_round: 0 });
    this._emit(campaignId, 'round_completed', {
      round: 0,
      trainScore: trainSummary.accuracyPct,
      holdoutScore: holdoutSummary.accuracyPct,
    });
  }

  async _runOptimizationRound(campaignId, roundNumber, state) {
    const campaign = this.db.getCampaign(campaignId);
    const isRubric = campaign.eval_mode === 'rubric_judge';
    const origin = campaign.origin;
    const leader = campaign.leader || origin;

    // Freeze rubric criteria permanently as soon as Round 1 begins
    if (isRubric && !campaign.rubric_locked) {
      this.db.updateCampaign(campaignId, { rubric_locked: 1 });
      campaign.rubric_locked = true;
    }

    this.db.upsertRound({
      campaignId,
      roundNumber,
      status: 'running',
      optimizerNotes: `Diagnosing Train failures from ${leader.label} and proposing candidates...`,
    });
    this._emit(campaignId, 'round_started', { round: roundNumber });

    // STRICT ANTI-LEAKAGE: Only read Train split evaluations for the current Leader & Origin!
    const leaderTrainEvals = this.db.getEvaluationsForCandidate(leader.id, 'train');
    const originTrainEvals = this.db.getEvaluationsForCandidate(origin.id, 'train');
    const originHoldoutEvals = this.db.getEvaluationsForCandidate(origin.id, 'holdout');
    const leaderTrainSummary = summarizeEvaluations(leaderTrainEvals, {
      evalMode: campaign.eval_mode,
    });
    const trainFailures = leaderTrainSummary.recordSummaries
      .filter((r) => r.hitStatus !== 'always hit')
      .sort((a, b) => (a.meanScore ?? a.passRate) - (b.meanScore ?? b.passRate));

    const priorNotes = this.db
      .getRounds(campaignId)
      .filter((r) => r.round_number > 0 && r.optimizer_notes)
      .map((r) => r.optimizer_notes);

    const feedbackCases =
      trainFailures.length > 0
        ? trainFailures
        : leaderTrainSummary.recordSummaries.slice(0, 3);

    const resolvedLang = resolveTargetLanguage(
      campaign.target_language,
      campaign.campaign_goal,
      campaign.origin_prompt,
      ...(campaign.rubric_criteria || [])
    );

    const meta = isRubric
      ? buildRubricOptimizerMetaPrompt({
          currentLeaderPrompt: leader.prompt_text,
          originPrompt: campaign.origin_prompt,
          campaignGoal: campaign.campaign_goal,
          rubricCriteria: campaign.rubric_criteria,
          trainFailurePatterns: aggregateRubricFailures(leaderTrainSummary.recordSummaries),
          trainFailures: feedbackCases,
          roundNumber,
          candidatesPerRound: campaign.candidates_per_round,
          priorNotes,
          targetLanguage: resolvedLang,
        })
      : buildOptimizerMetaPrompt({
          currentLeaderPrompt: leader.prompt_text,
          trainFailures: feedbackCases,
          evalConfig: campaign.eval_config,
          roundNumber,
          candidatesPerRound: campaign.candidates_per_round,
          priorNotes,
          targetLanguage: resolvedLang,
        });

    const servedSet = new Set();
    this._setProgress(campaignId, {
      phase: 'synthesizing',
      round: roundNumber,
      candidateLabel: `Round ${roundNumber}`,
      split: 'train',
      completed: 0,
      total: 1,
      provider: campaign.provider,
      message: `Round ${roundNumber}: Synthesizing candidate prompts...`,
    });
    const optResponse = await this.llm.generate({
      provider: campaign.provider,
      model: campaign.model,
      systemPrompt: meta.systemPrompt,
      userPrompt: meta.userPrompt,
      temperature: 0.4,
      jsonMode: true,
      useCache: true,
      trySalt: `opt-r${roundNumber}`,
      purpose: 'optimizer',
      byokKeys: state.byokKeys || null,
      workspaceScope: state.workspaceScope || '',
    });
    servedSet.add(optResponse.cached ? 'cache' : optResponse.provider);

    if (state.abort) return;

    const proposals = parseCandidateProposals(
      optResponse.text,
      leader.prompt_text,
      campaign.candidates_per_round
    );

    // Anti-bloat guard in rubric_judge mode: drop bloated proposals if non-bloated ones exist,
    // otherwise keep with a soft length penalty so walls of text don't win unfairly.
    let candidateProposals = proposals.candidates;
    if (isRubric) {
      const annotated = candidateProposals.map((p) => ({
        ...p,
        bloat: checkAntiBloat(p.prompt, campaign.origin_prompt),
      }));
      const nonBloated = annotated.filter((p) => !p.bloat.bloated);
      candidateProposals = (nonBloated.length > 0 ? nonBloated : annotated).map((p) => ({
        prompt: p.prompt,
        rationale: p.bloat.bloated
          ? `${p.rationale} [anti-bloat penalty: ${p.bloat.length}/${p.bloat.maxAllowedLength} chars]`
          : p.rationale,
        bloat: p.bloat,
      }));
    }

    const roundCandidates = [];
    for (let i = 0; i < candidateProposals.length; i++) {
      if (state.abort) return;
      const p = candidateProposals[i];
      const label = `C${roundNumber}.${i + 1}`;
      const candidate = this.db.createCandidate({
        campaignId,
        roundNumber,
        label,
        promptText: p.prompt,
        rationale: p.rationale,
        isOrigin: false,
        isLeader: false,
      });

      this._emit(campaignId, 'candidate_evaluating', {
        round: roundNumber,
        label,
        candidateId: candidate.id,
      });

      // Evaluate ONLY on Train split during candidate selection
      const trainSummary = await this._evaluateCandidateOnSplit(
        campaign,
        candidate,
        'train',
        state,
        servedSet
      );
      if (state.abort) return;

      const candTrainEvals = this.db.getEvaluationsForCandidate(candidate.id, 'train');
      const trainDelta = computeFixedRegressed(originTrainEvals, candTrainEvals);
      const trainLift = round1(trainSummary.accuracyPct - (origin.train_score ?? 0));
      const bloatPenalty = isRubric && p.bloat?.bloated ? p.bloat.penaltyPct : 0;

      this.db.updateCandidateMetrics(candidate.id, {
        train_score: trainSummary.accuracyPct,
        train_lift: trainLift,
        all_passed_rate: trainSummary.allPassedPct,
        train_fixed: trainDelta.fixed,
        train_regressed: trainDelta.regressed,
        always_hit: trainSummary.alwaysHit,
        partly_hit: trainSummary.partlyHit,
        never_hit: trainSummary.neverHit,
      });

      roundCandidates.push({
        candidate: this.db.getCandidate(candidate.id),
        trainSummary,
        trainDelta,
        effectiveTrainScore: trainSummary.accuracyPct - bloatPenalty,
      });
    }

    // Select best candidate from this round on Train split
    roundCandidates.sort((a, b) => {
      if (isRubric) {
        if (b.effectiveTrainScore !== a.effectiveTrainScore) {
          return b.effectiveTrainScore - a.effectiveTrainScore;
        }
        if (b.trainSummary.allPassedPct !== a.trainSummary.allPassedPct) {
          return b.trainSummary.allPassedPct - a.trainSummary.allPassedPct;
        }
        if (a.trainDelta.regressed !== b.trainDelta.regressed) {
          return a.trainDelta.regressed - b.trainDelta.regressed;
        }
        return a.candidate.prompt_text.length - b.candidate.prompt_text.length;
      }
      if (b.trainSummary.accuracyPct !== a.trainSummary.accuracyPct) {
        return b.trainSummary.accuracyPct - a.trainSummary.accuracyPct;
      }
      if (b.trainSummary.alwaysHit !== a.trainSummary.alwaysHit) {
        return b.trainSummary.alwaysHit - a.trainSummary.alwaysHit;
      }
      return a.trainSummary.neverHit - b.trainSummary.neverHit;
    });

    const bestRound = roundCandidates[0];
    let promotedLeader = leader;

    // Evaluate best round candidate on unseen Holdout (OOS) split
    if (bestRound) {
      const holdoutSummary = await this._evaluateCandidateOnSplit(
        campaign,
        bestRound.candidate,
        'holdout',
        state,
        servedSet
      );
      if (state.abort) return;

      const candHoldoutEvals = this.db.getEvaluationsForCandidate(bestRound.candidate.id, 'holdout');
      const holdoutDelta = computeFixedRegressed(originHoldoutEvals, candHoldoutEvals);
      const holdoutLift = round1(holdoutSummary.accuracyPct - (origin.holdout_score ?? 0));

      this.db.updateCandidateMetrics(bestRound.candidate.id, {
        holdout_score: holdoutSummary.accuracyPct,
        holdout_lift: holdoutLift,
        holdout_all_passed_rate: holdoutSummary.allPassedPct,
        holdout_fixed: holdoutDelta.fixed,
        holdout_regressed: holdoutDelta.regressed,
        holdout_always_hit: holdoutSummary.alwaysHit,
        holdout_partly_hit: holdoutSummary.partlyHit,
        holdout_never_hit: holdoutSummary.neverHit,
      });

      const refreshedBest = this.db.getCandidate(bestRound.candidate.id);
      const leaderBloat = isRubric
        ? checkAntiBloat(leader.prompt_text, campaign.origin_prompt).penaltyPct
        : 0;
      const leaderEffective = (leader.train_score ?? -1) - leaderBloat;
      const beatsLeaderOnTrain = isRubric
        ? bestRound.effectiveTrainScore > leaderEffective ||
          (bestRound.effectiveTrainScore === leaderEffective &&
            (refreshedBest.all_passed_rate ?? -1) > (leader.all_passed_rate ?? -1)) ||
          (bestRound.effectiveTrainScore === leaderEffective &&
            (refreshedBest.all_passed_rate ?? -1) === (leader.all_passed_rate ?? -1) &&
            (refreshedBest.train_regressed ?? 999) < (leader.train_regressed ?? 999))
        : refreshedBest.train_score > (leader.train_score ?? -1) ||
          (refreshedBest.train_score === (leader.train_score ?? -1) &&
            refreshedBest.always_hit > (leader.always_hit ?? -1));

      if (beatsLeaderOnTrain) {
        this.db.setLeader(campaignId, refreshedBest.id);
        promotedLeader = refreshedBest;
      }
    }

    const finalLeader = this.db.getCandidate(promotedLeader.id);
    const roundNote = `${proposals.notes} Best candidate: ${bestRound?.candidate.label || 'none'} (Train ${bestRound?.trainSummary.accuracyPct ?? 0}%). Current Leader: ${finalLeader.label} (Train ${finalLeader.train_score}% | Holdout ${finalLeader.holdout_score}%).`;

    this.db.upsertRound({
      campaignId,
      roundNumber,
      status: 'completed',
      optimizerNotes: roundNote,
      servedProviders: [...servedSet],
      bestCandidateId: bestRound?.candidate.id || leader.id,
      leaderTrainScore: finalLeader.train_score,
      leaderHoldoutScore: finalLeader.holdout_score,
      completed: true,
    });
    this.db.updateCampaign(campaignId, { current_round: roundNumber });
    this._emit(campaignId, 'round_completed', {
      round: roundNumber,
      leader: finalLeader.label,
      trainScore: finalLeader.train_score,
      holdoutScore: finalLeader.holdout_score,
    });
  }

  async _evaluateCandidateOnSplit(campaign, candidate, split, state, servedSet = null) {
    const rows = this.db.getDatasetRows(campaign.id, split);
    const tries = Math.max(1, Number(campaign.tries_per_record || 1));

    const tasks = [];
    for (const row of rows) {
      for (let t = 1; t <= tries; t++) {
        tasks.push({ row, tryIndex: t });
      }
    }

    const total = tasks.length;
    let completed = 0;
    let nextIdx = 0;

    this._setProgress(campaign.id, {
      phase: 'evaluating',
      round: candidate.round_number,
      candidateLabel: candidate.label,
      split,
      completed: 0,
      total,
      provider: campaign.provider,
      message: `Evaluating 0 / ${total} rows (${candidate.label} · ${split})`,
    });

    const worker = async () => {
      while (!state.abort) {
        const idx = nextIdx++;
        if (idx >= tasks.length) return;
        const { row, tryIndex } = tasks[idx];

        const isRubric = campaign.eval_mode === 'rubric_judge';
        const resolvedLang = resolveTargetLanguage(
          campaign.target_language,
          campaign.campaign_goal,
          campaign.origin_prompt,
          row.input
        );
        const temperature = tryIndex === 1 ? 0 : 0.25;
        const llmRes = await this.llm.generate({
          provider: campaign.provider,
          model: campaign.model,
          systemPrompt: candidate.prompt_text,
          userPrompt: row.input,
          temperature,
          jsonMode: false,
          useCache: true,
          trySalt: tries > 1 ? `try-${tryIndex}` : '',
          purpose: isRubric ? 'eval_open_text' : 'eval',
          byokKeys: state.byokKeys || null,
          workspaceScope: state.workspaceScope || '',
        });

        if (state.abort) return;

        const sourceLabel = llmRes.cached ? 'cache' : llmRes.provider;
        if (servedSet) {
          servedSet.add(sourceLabel);
        }

        if (isRubric) {
          const judgeRes = await evaluateWithRubric({
            input: row.input,
            output: llmRes.text,
            criteria: campaign.rubric_criteria,
            reference: typeof row.expected === 'string' ? row.expected : '',
            generatorProvider: llmRes.provider,
            targetLanguage: resolvedLang,
            llm: this.llm,
            requestedProvider: campaign.provider,
            byokKeys: state.byokKeys || null,
            workspaceScope: state.workspaceScope || '',
          });

          if (state.abort) return;

          this.db.recordEvaluation({
            campaignId: campaign.id,
            candidateId: candidate.id,
            rowId: row.id,
            split,
            tryIndex,
            passed: judgeRes.allPassed,
            score: judgeRes.score,
            rawOutput: llmRes.text,
            parsedOutput: null,
            gates: {},
            failureReasons: judgeRes.failureReasons,
            diff: [],
            latencyMs: (llmRes.latencyMs || 0) + (judgeRes.latencyMs || 0),
            cached: llmRes.cached && judgeRes.cached,
            servedProvider: llmRes.provider,
            servedModel: llmRes.model,
            judgeProvider: judgeRes.cached ? 'cache' : judgeRes.judgeProvider,
            judgeModel: judgeRes.judgeModel,
            rubricResults: judgeRes.results,
            promptTokens: (llmRes.promptTokens || 0) + (judgeRes.promptTokens || 0),
            completionTokens: (llmRes.completionTokens || 0) + (judgeRes.completionTokens || 0),
          });
        } else {
          const ev = evaluateOutput({
            rawOutput: llmRes.text,
            input: row.input,
            expected: row.expected,
            config: {
              ...(campaign.eval_config || {}),
              normalizeText: Boolean(campaign.normalize_text),
              targetLanguage: resolvedLang,
            },
          });

          this.db.recordEvaluation({
            campaignId: campaign.id,
            candidateId: candidate.id,
            rowId: row.id,
            split,
            tryIndex,
            passed: ev.passed,
            score: ev.score,
            rawOutput: llmRes.text,
            parsedOutput: ev.parsedOutput,
            gates: ev.gates,
            failureReasons: ev.failureReasons,
            diff: ev.diff,
            latencyMs: llmRes.latencyMs,
            cached: llmRes.cached,
            servedProvider: llmRes.provider,
            servedModel: llmRes.model,
            promptTokens: llmRes.promptTokens,
            completionTokens: llmRes.completionTokens,
          });
        }

        completed += 1;
        this._setProgress(campaign.id, {
          phase: 'evaluating',
          round: candidate.round_number,
          candidateLabel: candidate.label,
          split,
          completed,
          total,
          provider: sourceLabel,
          model: llmRes.model,
          message: `Evaluating ${completed} / ${total} rows (${candidate.label} · ${split}) · provider: ${sourceLabel}`,
        });
      }
    };

    const workerCount = Math.min(this.concurrency, Math.max(1, tasks.length));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (state.abort) return summarizeEvaluations([], { evalMode: campaign.eval_mode });
    const evals = this.db.getEvaluationsForCandidate(candidate.id, split);
    return summarizeEvaluations(evals, { evalMode: campaign.eval_mode });
  }

  _setProgress(campaignId, progress) {
    this._progress.set(Number(campaignId), progress);
    this._emit(campaignId, 'eval_progress', { progress });
  }

  _emit(campaignId, type, payload = {}) {
    try {
      this.onEvent({ campaignId, type, timestamp: Date.now(), ...payload });
    } catch {
      // Never fail optimization on listener error
    }
  }
}

function round1(n) {
  return Math.round(n * 10) / 10;
}
