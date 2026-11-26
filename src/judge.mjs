import { AUTO_FAILOVER_ORDER } from './llm.mjs';

/**
 * Build the disciplined single-call Binary Rubric Judge prompt.
 * - Evaluates ALL criteria in ONE API call (conserves free-tier RPM).
 * - Enforces Reason-Before-Verdict (`reason` key BEFORE `pass` boolean).
 * - Enforces Anti-Verbosity Guard (do NOT reward length, filler, or fluff).
 */
export function buildJudgePrompt({
  input,
  output,
  criteria = [],
  reference = '',
  targetLanguage = 'en',
}) {
  const numbered = criteria.map((c, i) => `${i + 1}. ${c}`).join('\n');
  const lang = String(targetLanguage || 'en').toLowerCase();
  const reasonLangRule =
    lang === 'ar'
      ? 'REASON LANGUAGE: Write each concise 1-line "reason" in natural Arabic (العربية), while keeping all JSON keys ("results", "criterion", "reason", "pass") strictly in English.'
      : lang === 'fr'
        ? 'REASON LANGUAGE: Write each concise 1-line "reason" in natural French (Français), while keeping all JSON keys ("results", "criterion", "reason", "pass") strictly in English.'
        : 'REASON LANGUAGE: Write each concise 1-line "reason" in concise English.';

  const systemPrompt = [
    'You are a strict, impartial binary rubric judge evaluating an AI response.',
    'CLEAN / NEGATIVE-CONTROL RULE: First verify whether the input actually contains the defect/issue being audited. If the input is genuinely clean/valid and contains NO defect, and the model output accurately confirms it is clean without fabricating false problems, then defect-dependent criteria (e.g., quoting offending lines, suggesting fixes, explaining defect risks) MUST be graded pass: true with a reason stating the input is a valid clean case.',
    'ANTI-VERBOSITY GUARD: Do NOT reward length, filler, padding, or stylistic fluff. A concise, accurate response that satisfies the criterion MUST pass; a verbose response that lacks concrete evidence MUST fail.',
    'REASON-BEFORE-VERDICT: For every criterion, write a concise 1-line factual "reason" citing concrete evidence (or its absence) from the output BEFORE deciding the boolean "pass" verdict.',
    reasonLangRule,
    'Each criterion verdict MUST be strictly binary: true or false (never partial credit inside a single criterion).',
    'Output ONLY strict raw JSON with NO markdown fences and NO extra prose, matching this exact schema with "reason" BEFORE "pass":',
    '{"results":[{"criterion":"<exact criterion text>","reason":"<concise 1-line evidence from output>","pass":true}]}',
  ].join('\n');

  const userParts = [
    '=== USER INPUT ===',
    String(input ?? ''),
    '',
    '=== MODEL OUTPUT TO EVALUATE ===',
    String(output ?? ''),
  ];

  if (reference && String(reference).trim()) {
    userParts.push('', '=== OPTIONAL REFERENCE NOTES ===', String(reference).trim());
  }

  userParts.push(
    '',
    `=== BINARY RUBRIC CRITERIA (${criteria.length} checks — evaluate ALL in one JSON object) ===`,
    numbered,
    '',
    'Return strict raw JSON ONLY: {"results":[{"criterion":"...","reason":"...","pass":true|false}]}'
  );

  return {
    systemPrompt,
    userPrompt: userParts.join('\n'),
  };
}

/**
 * Parse and validate strict Reason-Before-Verdict judge JSON output.
 */
export function parseJudgeResponse(rawText, criteria = []) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) {
    return { ok: false, error: 'Empty judge response' };
  }

  // Strip accidental code fences if a model wrapped valid JSON
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        parsed = JSON.parse(cleaned.slice(start, end + 1));
      } catch (err) {
        return { ok: false, error: `Malformed judge JSON: ${err.message}` };
      }
    } else {
      return { ok: false, error: 'Judge response is not valid JSON' };
    }
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.results)) {
    return { ok: false, error: 'Judge JSON missing "results" array' };
  }

  if (parsed.results.length === 0) {
    return { ok: false, error: 'Judge JSON "results" array is empty' };
  }

  // Map results cleanly to the expected criteria order
  const normalized = [];
  for (let i = 0; i < criteria.length; i++) {
    const expectedCrit = String(criteria[i]).trim();
    const byName = parsed.results.find(
      (r) =>
        r &&
        typeof r.criterion === 'string' &&
        r.criterion.trim().toLowerCase() === expectedCrit.toLowerCase()
    );
    const entry = byName || parsed.results[i];
    if (!entry || typeof entry !== 'object') {
      return { ok: false, error: `Missing judge verdict for criterion #${i + 1}` };
    }
    if (typeof entry.pass !== 'boolean') {
      return {
        ok: false,
        error: `Criterion #${i + 1} "pass" must be boolean, got ${typeof entry.pass}`,
      };
    }

    const keys = Object.keys(entry);
    const reasonIdx = keys.indexOf('reason');
    const passIdx = keys.indexOf('pass');
    const reason =
      typeof entry.reason === 'string' && entry.reason.trim()
        ? entry.reason.trim()
        : entry.pass
          ? 'Evidence present in output.'
          : 'Required evidence missing from output.';

    normalized.push({
      criterion: expectedCrit,
      reason,
      pass: entry.pass,
      reasonBeforePass: reasonIdx >= 0 && passIdx >= 0 ? reasonIdx < passIdx : true,
    });
  }

  return {
    ok: true,
    results: normalized,
  };
}

/**
 * Cross-Model Judge Provider Selection:
 * Prefers a DIFFERENT healthy $0.00 free provider than `generatorProvider` when available
 * (e.g., groq generates -> gemini or openrouter judges).
 * Falls back to any healthy free provider if only one is healthy.
 */
export function pickJudgeProvider({
  llm = null,
  generatorProvider = '',
  requestedProvider = 'auto',
  byokKeys = null,
} = {}) {
  const gen = String(generatorProvider || '').toLowerCase();
  const req = String(requestedProvider || 'auto').toLowerCase();

  if (req === 'simulator' || gen === 'simulator') {
    return 'simulator';
  }
  if (!llm || typeof llm.getProviderSummary !== 'function') {
    return 'auto';
  }

  const summary = llm.getProviderSummary();
  const providers = Array.isArray(summary?.providers) ? summary.providers : [];

  const healthyFree = AUTO_FAILOVER_ORDER.filter((id) => {
    const info = providers.find((p) => p.id === id);
    const hasByok = Boolean(byokKeys && byokKeys[id]);
    const detected = hasByok || Boolean(info && info.detected);
    const degraded = Boolean(info && info.status === 'degraded');
    return detected && !degraded;
  });

  // 1. Prefer a DIFFERENT healthy free provider than the generator
  const crossHealthy = healthyFree.find((id) => id !== gen);
  if (crossHealthy) return crossHealthy;

  // 2. Otherwise try any different detected free provider (even if previously degraded)
  const detectedFree = AUTO_FAILOVER_ORDER.filter((id) => {
    const info = providers.find((p) => p.id === id);
    return info && info.detected;
  });
  const crossDetected = detectedFree.find((id) => id !== gen);
  if (crossDetected && healthyFree.length === 0) return crossDetected;

  // 3. Fall back to the single healthy provider (same as generator) or 'auto'
  return healthyFree[0] || 'auto';
}

/**
 * Disciplined Binary Rubric Judge Evaluator.
 * - Evaluates all criteria in ONE single API call at temperature = 0.
 * - Retries ONCE if judge JSON is malformed.
 * - Uses Cross-Model Judging + SQLite llm_cache (0 API calls on repeat).
 * - Computes fractional score `passedCount / totalCriteria` + `allPassed`.
 */
export async function evaluateWithRubric({
  input,
  output,
  criteria = [],
  reference = '',
  generatorProvider = '',
  targetLanguage = 'en',
  llm = null,
  llmCall = null,
  requestedProvider = 'auto',
  byokKeys = null,
  workspaceScope = '',
}) {
  const cleanCriteria = (criteria || []).map((c) => String(c).trim()).filter(Boolean);
  if (cleanCriteria.length === 0) {
    return {
      passed: true,
      allPassed: true,
      score: 1,
      passedCount: 0,
      totalCriteria: 0,
      results: [],
      failureReasons: [],
      judgeProvider: '',
      judgeModel: '',
      cached: false,
      latencyMs: 0,
      promptTokens: 0,
      completionTokens: 0,
    };
  }

  const prompt = buildJudgePrompt({
    input,
    output,
    criteria: cleanCriteria,
    reference,
    targetLanguage,
  });

  const preferredProvider = pickJudgeProvider({
    llm,
    generatorProvider,
    requestedProvider,
    byokKeys,
  });

  const invokeJudge = async ({ systemPrompt, userPrompt, useCache, trySalt }) => {
    if (typeof llmCall === 'function') {
      return llmCall({
        provider: preferredProvider,
        systemPrompt,
        userPrompt,
        temperature: 0,
        jsonMode: true,
        useCache,
        trySalt,
        purpose: 'judge',
      });
    }
    if (!llm) {
      throw new Error('evaluateWithRubric requires either an llm engine or llmCall function.');
    }
    try {
      return await llm.generate({
        provider: preferredProvider,
        systemPrompt,
        userPrompt,
        temperature: 0,
        jsonMode: true,
        useCache,
        trySalt,
        purpose: 'judge',
        maxTokens: 700,
        byokKeys,
        workspaceScope,
      });
    } catch (err) {
      // If the specific cross-model provider failed, gracefully fall back through auto failover
      if (preferredProvider !== 'auto' && preferredProvider !== 'simulator') {
        return llm.generate({
          provider: 'auto',
          systemPrompt,
          userPrompt,
          temperature: 0,
          jsonMode: true,
          useCache,
          trySalt,
          purpose: 'judge',
          maxTokens: 700,
          byokKeys,
          workspaceScope,
        });
      }
      throw err;
    }
  };

  let res = await invokeJudge({
    systemPrompt: prompt.systemPrompt,
    userPrompt: prompt.userPrompt,
    useCache: true,
    trySalt: 'rubric-v1',
  });

  let parsed = parseJudgeResponse(res.text, cleanCriteria);

  // Retry ONCE if malformed JSON
  if (!parsed.ok) {
    const repairPrompt = `${prompt.userPrompt}\n\nIMPORTANT: Your previous response was not valid JSON (${parsed.error}). Output ONLY a single strict raw JSON object {"results":[{"criterion":"...","reason":"...","pass":true|false}]} with NO markdown fences.`;
    res = await invokeJudge({
      systemPrompt: prompt.systemPrompt,
      userPrompt: repairPrompt,
      useCache: false,
      trySalt: 'rubric-v1-retry',
    });
    parsed = parseJudgeResponse(res.text, cleanCriteria);
  }

  if (!parsed.ok) {
    // Graceful failure without crashing the optimization round
    const failedResults = cleanCriteria.map((c) => ({
      criterion: c,
      reason: `Judge JSON parse error: ${parsed.error}`,
      pass: false,
      reasonBeforePass: true,
    }));
    return {
      passed: false,
      allPassed: false,
      score: 0,
      passedCount: 0,
      totalCriteria: cleanCriteria.length,
      results: failedResults,
      failureReasons: [`judge_parse_error: ${parsed.error}`],
      judgeProvider: res.provider || preferredProvider,
      judgeModel: res.model || '',
      cached: Boolean(res.cached),
      latencyMs: res.latencyMs || 0,
      promptTokens: res.promptTokens || 0,
      completionTokens: res.completionTokens || 0,
    };
  }

  const passedCount = parsed.results.filter((r) => r.pass).length;
  const totalCriteria = cleanCriteria.length;
  const score = Math.round((passedCount / totalCriteria) * 10000) / 10000;
  const allPassed = passedCount === totalCriteria;
  const failureReasons = parsed.results
    .filter((r) => !r.pass)
    .map((r) => `[${r.criterion}] ${r.reason}`);

  return {
    passed: allPassed,
    allPassed,
    score,
    passedCount,
    totalCriteria,
    results: parsed.results,
    failureReasons,
    judgeProvider: res.provider || preferredProvider,
    judgeModel: res.model || '',
    cached: Boolean(res.cached),
    latencyMs: res.latencyMs || 0,
    promptTokens: res.promptTokens || 0,
    completionTokens: res.completionTokens || 0,
  };
}
