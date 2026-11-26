/**
 * Deterministic Evaluators First (`src/evaluators.mjs`)
 * Hard programmatic gates run before any LLM judgment:
 *   1. valid_json
 *   2. schema_match
 *   3. no_hallucinated_urls
 *   4. exact_or_regex_match
 */

export { evaluateWithRubric, buildJudgePrompt, parseJudgeResponse, pickJudgeProvider } from './judge.mjs';

const URL_REGEX = /\bhttps?:\/\/[^\s"'<>)\]}]+/gi;

const ARABIC_CHAR_RE = /[\u0600-\u06FF]/;
const FRENCH_ACCENT_RE = /[éèêëàâçùûîïôœÉÈÊËÀÂÇÙÛÎÏÔŒ]/;
const FRENCH_WORDS_RE =
  /\b(le|la|les|des|une|pour|avec|dans|est|sur|pas|nous|vous|votre|vos|être|avoir|créer|analyser|vérifier|réponse|résumé|sans|mais|très|plus)\b/i;

/**
 * Lightweight language detector: reliably detects 'ar', 'fr', or 'en'.
 */
export function detectLanguage(text) {
  const s = String(text ?? '');
  if (!s.trim()) return 'en';
  if (ARABIC_CHAR_RE.test(s)) return 'ar';
  if (FRENCH_ACCENT_RE.test(s)) return 'fr';
  const frMatches = s.match(new RegExp(FRENCH_WORDS_RE.source, 'gi')) || [];
  if (frMatches.length >= 2) return 'fr';
  return 'en';
}

/**
 * Resolve campaign target_language ('auto' | 'ar' | 'en' | 'fr') to a concrete code ('ar' | 'en' | 'fr').
 */
export function resolveTargetLanguage(targetLanguage = 'auto', ...sampleTexts) {
  const req = String(targetLanguage || 'auto').toLowerCase();
  if (req === 'ar' || req === 'en' || req === 'fr') return req;
  return detectLanguage(sampleTexts.filter(Boolean).join('\n'));
}

/**
 * Normalize Arabic and French text for fair deterministic comparison without altering stored raw outputs.
 * - Arabic: strip tashkeel/diacritics & tatweel, normalize Alef (أ إ آ ٱ -> ا),
 *   Teh Marbuta (ة -> ه), Alef Maksura (ى -> ي), convert Arabic-Indic digits (٠-٩ -> 0-9).
 * - French: fold accents/diacritics via NFD, expand œ -> oe, normalize curly quotes/guillemets.
 * - Collapse extra whitespace while preserving original letter casing.
 */
export function normalizeMultilingualText(text, lang = 'auto') {
  if (typeof text !== 'string') return text;
  let out = text;
  const mode = String(lang || 'auto').toLowerCase();

  // Arabic normalization
  if (mode === 'ar' || mode === 'auto' || ARABIC_CHAR_RE.test(out)) {
    out = out
      .replace(/[\u064B-\u065F\u0670]/g, '') // diacritics / tashkeel
      .replace(/\u0640/g, '') // tatweel
      .replace(/[أإآٱ]/g, 'ا') // Alef forms
      .replace(/ة/g, 'ه') // Teh Marbuta
      .replace(/ى/g, 'ي') // Alef Maksura
      .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)) // Arabic-Indic digits
      .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0)); // Extended Arabic-Indic digits
  }

  // French & Latin diacritics / typography normalization
  if (mode === 'fr' || mode === 'auto' || FRENCH_ACCENT_RE.test(out)) {
    out = out
      .replace(/œ/g, 'oe')
      .replace(/Œ/g, 'OE')
      .replace(/æ/g, 'ae')
      .replace(/Æ/g, 'AE')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '') // Latin combining diacritical marks
      .normalize('NFC')
      .replace(/[\u2018\u2019\u02BC]/g, "'") // curly apostrophes
      .replace(/[\u00AB\u00BB\u201C\u201D]/g, '"'); // guillemets & curly double quotes
  }

  return out.replace(/\s+/g, ' ').trim();
}

/**
 * ReDoS Protection: reject patterns > 250 chars, nested quantifiers (e.g. `(a+)+`, `(.*)*`,
 * `([a-z]+)*`, `(a|aa)+`), adjacent quantifiers, or excessive backreferences before compiling RegExp.
 */
export function isSafeRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 250) {
    return false;
  }

  // Reject excessive backreferences (\1 .. \9)
  const backrefs = pattern.match(/(^|[^\\])\\[1-9]/g) || [];
  if (backrefs.length > 2) return false;

  // Walk pattern tracking parenthesized group nesting & inner quantifiers/alternations
  const stack = [];
  let inCharClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1; // skip escaped char
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false, start: i });
      continue;
    }
    if (ch === '|') {
      if (stack.length > 0) stack[stack.length - 1].hasAlternation = true;
      continue;
    }
    if (ch === ')') {
      const group = stack.pop();
      if (!group) continue;
      const next = pattern[i + 1];
      const isQuantified = next === '+' || next === '*' || next === '{';
      if (isQuantified) {
        // Nested quantifier inside quantified group: (a+)+, (.*)*, ([a-z]+)*
        if (group.hasQuantifier) return false;
        // Overlapping alternation inside quantified group: (a|aa)+, (ab|a)+
        if (group.hasAlternation) {
          const inner = pattern.slice(group.start + 1, i).replace(/^\?(?:[:=!<][^:]*)?/, '');
          const branches = inner.split('|').filter(Boolean);
          for (let a = 0; a < branches.length; a++) {
            for (let b = 0; b < branches.length; b++) {
              if (a !== b && (branches[a].startsWith(branches[b]) || branches[b].startsWith(branches[a]))) {
                return false;
              }
            }
          }
          // Any wildcard inside a quantified alternation group is also risky
          if (/[.*]/.test(inner)) return false;
        }
      }
      // Propagate inner quantifier flag up to parent group
      if (stack.length > 0 && (group.hasQuantifier || isQuantified)) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '{') {
      // Reject adjacent unescaped quantifiers like ++, **, *+
      const prev = pattern[i - 1];
      if (prev === '+' || prev === '*' || prev === '}') {
        return false;
      }
      if (stack.length > 0) {
        stack[stack.length - 1].hasQuantifier = true;
      }
    }
  }

  return true;
}

/**
 * Parse a string formatted as `/pattern/flags` (e.g., `/notion/i`, `/.{15,}/s`) into a RegExp.
 * Returns null for plain strings; throws nothing. Returns `{ unsafe: true }` when `checkSafety` is true
 * and `isSafeRegex(pattern)` rejects the pattern.
 */
export function parseRegexLiteral(value, { returnMeta = false } = {}) {
  if (typeof value !== 'string' || value.length < 3 || !value.startsWith('/')) {
    return null;
  }
  const lastSlash = value.lastIndexOf('/');
  if (lastSlash <= 1) return null;
  const pattern = value.slice(1, lastSlash);
  const flags = value.slice(lastSlash + 1);
  if (!/^[dgimsuvy]*$/.test(flags)) return null;

  if (!isSafeRegex(pattern)) {
    return returnMeta ? { unsafe: true, pattern, flags } : null;
  }
  try {
    const regex = new RegExp(pattern, flags);
    return returnMeta ? { unsafe: false, regex, pattern, flags } : regex;
  } catch {
    return null;
  }
}

/**
 * Recursively extract all URLs from a string, array, or plain object.
 */
export function extractUrls(value, out = []) {
  if (typeof value === 'string') {
    for (const match of value.matchAll(URL_REGEX)) {
      const cleaned = match[0].replace(/[.,;:!?]+$/, '');
      if (cleaned) out.push(cleaned);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractUrls(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) extractUrls(v, out);
    return out;
  }
  return out;
}

/**
 * Infer deterministic schema & enum rules from dataset expected values.
 */
export function inferEvalConfig(rows = []) {
  const expectedObjects = rows
    .map((r) => r.expected)
    .filter((e) => e && typeof e === 'object' && !Array.isArray(e));

  if (expectedObjects.length === 0) {
    return {
      expectJson: false,
      strictKeys: false,
      requiredKeys: [],
      enums: {},
      types: {},
      gates: {
        valid_json: false,
        schema_match: false,
        no_hallucinated_urls: true,
        exact_or_regex_match: true,
      },
    };
  }

  const keyCounts = new Map();
  const valueSets = new Map();
  const typeSets = new Map();
  const regexKeys = new Set();

  for (const obj of expectedObjects) {
    for (const [k, v] of Object.entries(obj)) {
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
      const t = Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v;
      if (!typeSets.has(k)) typeSets.set(k, new Set());
      typeSets.get(k).add(t);

      if (typeof v === 'string') {
        if (parseRegexLiteral(v)) {
          regexKeys.add(k);
        } else if (!v.startsWith('http://') && !v.startsWith('https://')) {
          if (!valueSets.has(k)) valueSets.set(k, new Set());
          valueSets.get(k).add(v);
        }
      }
    }
  }

  const requiredKeys = [];
  const types = {};
  const enums = {};

  for (const [k, cnt] of keyCounts.entries()) {
    if (cnt === expectedObjects.length) {
      requiredKeys.push(k);
    }
    const tList = [...(typeSets.get(k) || [])];
    if (tList.length === 1) {
      types[k] = tList[0];
    }
    const vals = [...(valueSets.get(k) || [])];
    // Treat string fields with compact repeated vocabulary as enum fields,
    // EXCEPT fields that use /pattern/flags regex matching on any row.
    if (
      !regexKeys.has(k) &&
      types[k] === 'string' &&
      vals.length > 0 &&
      vals.length <= Math.max(8, Math.floor(expectedObjects.length * 0.75)) &&
      vals.every((s) => s.length <= 40 && !s.includes(' '))
    ) {
      enums[k] = vals.sort();
    }
  }

  return {
    expectJson: true,
    strictKeys: true,
    requiredKeys,
    enums,
    types,
    gates: {
      valid_json: true,
      schema_match: true,
      no_hallucinated_urls: true,
      exact_or_regex_match: true,
    },
  };
}

/**
 * Evaluate a single model output against deterministic gates.
 */
export function evaluateOutput({ rawOutput, input = '', expected, config = {} }) {
  const expectJson =
    config.expectJson ??
    (expected !== null && typeof expected === 'object');

  const enabledGates = {
    valid_json: config.gates?.valid_json ?? expectJson,
    schema_match: config.gates?.schema_match ?? (expectJson && !Array.isArray(expected)),
    no_hallucinated_urls: config.gates?.no_hallucinated_urls ?? true,
    exact_or_regex_match: config.gates?.exact_or_regex_match ?? true,
  };

  const gates = {};
  const failureReasons = [];
  const diff = [];
  let parsed = null;

  const trimmed = String(rawOutput ?? '').trim();

  // ---- Gate 1: valid_json ----
  if (enabledGates.valid_json) {
    if (!trimmed) {
      gates.valid_json = { passed: false, reason: 'Empty output; expected strict JSON.' };
      failureReasons.push('valid_json: Empty output');
    } else {
      try {
        parsed = JSON.parse(trimmed);
        gates.valid_json = { passed: true, reason: 'Strict JSON parsed cleanly.' };
      } catch (err) {
        const hasFence = trimmed.includes('```');
        const reason = hasFence
          ? 'Output contains markdown code fences instead of strict raw JSON.'
          : `Invalid JSON: ${err.message}`;
        gates.valid_json = { passed: false, reason };
        failureReasons.push(`valid_json: ${reason}`);
      }
    }
  } else {
    gates.valid_json = { passed: true, skipped: true, reason: 'Skipped (non-JSON task).' };
  }

  // ---- Gate 2: schema_match ----
  if (enabledGates.schema_match) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const reason = 'Cannot verify schema because output is not a JSON object.';
      gates.schema_match = { passed: false, reason };
      failureReasons.push(`schema_match: ${reason}`);
    } else {
      const schemaErrors = [];
      const requiredKeys =
        Array.isArray(config.requiredKeys) && config.requiredKeys.length > 0
          ? config.requiredKeys
          : expected && typeof expected === 'object' && !Array.isArray(expected)
            ? Object.keys(expected)
            : [];

      const strictKeys = config.strictKeys ?? true;
      const actualKeys = Object.keys(parsed);

      const missingKeys = requiredKeys.filter((k) => !(k in parsed));
      if (missingKeys.length > 0) {
        schemaErrors.push(`Missing required keys: ${missingKeys.join(', ')}`);
      }

      if (strictKeys && requiredKeys.length > 0) {
        const extraKeys = actualKeys.filter((k) => !requiredKeys.includes(k));
        if (extraKeys.length > 0) {
          schemaErrors.push(`Unexpected extra keys: ${extraKeys.join(', ')}`);
        }
      }

      const types = config.types || {};
      for (const [k, expectedType] of Object.entries(types)) {
        if (!(k in parsed)) continue;
        const val = parsed[k];
        const actualType = Array.isArray(val) ? 'array' : val === null ? 'null' : typeof val;
        if (actualType !== expectedType) {
          schemaErrors.push(`Key "${k}" expected type ${expectedType}, got ${actualType}`);
        }
      }

      const normalizeText = Boolean(config.normalizeText);
      const targetLanguage = config.targetLanguage || 'auto';
      const enums = config.enums || {};
      for (const [k, allowedValues] of Object.entries(enums)) {
        if (!(k in parsed)) continue;
        if (Array.isArray(allowedValues) && allowedValues.length > 0) {
          const val = parsed[k];
          const exactOk = allowedValues.includes(val);
          const normOk =
            !exactOk &&
            normalizeText &&
            typeof val === 'string' &&
            allowedValues.some(
              (av) =>
                typeof av === 'string' &&
                normalizeMultilingualText(av, targetLanguage) ===
                  normalizeMultilingualText(val, targetLanguage)
            );
          if (!exactOk && !normOk) {
            schemaErrors.push(
              `Key "${k}" value "${String(val)}" not in allowed enum [${allowedValues.join(', ')}]`
            );
          }
        }
      }

      if (schemaErrors.length === 0) {
        gates.schema_match = { passed: true, reason: 'All required keys, types, and enums match.' };
      } else {
        const reason = schemaErrors.join('; ');
        gates.schema_match = { passed: false, reason };
        failureReasons.push(`schema_match: ${reason}`);
      }
    }
  } else {
    gates.schema_match = { passed: true, skipped: true, reason: 'Skipped.' };
  }

  // ---- Gate 3: no_hallucinated_urls ----
  if (enabledGates.no_hallucinated_urls) {
    const sourceText = String(input ?? '');
    const outputUrls = extractUrls(parsed !== null ? parsed : trimmed);
    const hallucinated = [...new Set(outputUrls)].filter((u) => !sourceText.includes(u));

    if (hallucinated.length === 0) {
      gates.no_hallucinated_urls = {
        passed: true,
        reason:
          outputUrls.length > 0
            ? `Verified ${outputUrls.length} URL(s) verbatim in input.`
            : 'No URLs emitted.',
      };
    } else {
      const reason = `Fabricated URL(s) not present verbatim in input: ${hallucinated.join(', ')}`;
      gates.no_hallucinated_urls = { passed: false, reason, hallucinated };
      failureReasons.push(`no_hallucinated_urls: ${reason}`);
    }
  } else {
    gates.no_hallucinated_urls = { passed: true, skipped: true, reason: 'Skipped.' };
  }

  // ---- Gate 4: exact_or_regex_match ----
  if (enabledGates.exact_or_regex_match) {
    if (expectJson) {
      if (!parsed || typeof parsed !== 'object') {
        const reason = 'Cannot compare fields because output is not valid JSON.';
        gates.exact_or_regex_match = { passed: false, reason };
        failureReasons.push(`exact_or_regex_match: ${reason}`);
      } else if (Array.isArray(expected)) {
        const ok = deepEqual(parsed, expected);
        diff.push({ field: '$', expected, actual: parsed, match: ok });
        gates.exact_or_regex_match = ok
          ? { passed: true, reason: 'JSON array matches expected.' }
          : { passed: false, reason: 'JSON array differs from expected.' };
        if (!ok) failureReasons.push('exact_or_regex_match: JSON array differs from expected');
      } else {
        const fieldErrors = [];
        const matchOpts = {
          caseInsensitive: Boolean(config.caseInsensitive),
          normalizeText: Boolean(config.normalizeText),
          targetLanguage: config.targetLanguage || 'auto',
        };
        for (const [k, expVal] of Object.entries(expected || {})) {
          const actVal = parsed[k];
          const matchResult = matchFieldValue(expVal, actVal, matchOpts);
          diff.push({
            field: k,
            expected: expVal,
            actual: actVal,
            match: matchResult.matched,
            reason: matchResult.reason,
          });
          if (!matchResult.matched) {
            fieldErrors.push(
              `"${k}": expected ${formatVal(expVal)}, got ${formatVal(actVal)}`
            );
          }
        }
        if (fieldErrors.length === 0) {
          gates.exact_or_regex_match = {
            passed: true,
            reason: 'All expected fields match.',
          };
        } else {
          const reason = fieldErrors.join('; ');
          gates.exact_or_regex_match = { passed: false, reason };
          failureReasons.push(`exact_or_regex_match: ${reason}`);
        }
      }
    } else {
      const matchResult = matchFieldValue(expected, trimmed, {
        caseInsensitive: Boolean(config.caseInsensitive),
        normalizeText: Boolean(config.normalizeText),
        targetLanguage: config.targetLanguage || 'auto',
      });
      diff.push({
        field: 'output',
        expected,
        actual: trimmed,
        match: matchResult.matched,
        reason: matchResult.reason,
      });
      if (matchResult.matched) {
        gates.exact_or_regex_match = { passed: true, reason: 'Output matches expected.' };
      } else {
        const reason = `Expected ${formatVal(expected)}, got ${formatVal(trimmed)}`;
        gates.exact_or_regex_match = { passed: false, reason };
        failureReasons.push(`exact_or_regex_match: ${reason}`);
      }
    }
  } else {
    gates.exact_or_regex_match = { passed: true, skipped: true, reason: 'Skipped.' };
  }

  const activeGates = Object.values(gates).filter((g) => !g.skipped);
  const passedCount = activeGates.filter((g) => g.passed).length;
  const passed = activeGates.every((g) => g.passed);
  const score = activeGates.length > 0 ? Math.round((passedCount / activeGates.length) * 1000) / 1000 : 1;

  return {
    passed,
    score,
    parsedOutput: parsed,
    gates,
    failureReasons,
    diff,
  };
}

/**
 * Match a field value against expected (exact match, normalized string array, or regex).
 */
export function matchFieldValue(
  expected,
  actual,
  { caseInsensitive = false, normalizeText = false, targetLanguage = 'auto' } = {}
) {
  const prep = (s) => {
    let v = normalizeText ? normalizeMultilingualText(s, targetLanguage) : s.trim();
    if (caseInsensitive) v = v.toLowerCase();
    return v;
  };

  // Regex object form: { regex: "^foo.*", flags: "i" }
  if (expected && typeof expected === 'object' && !Array.isArray(expected) && typeof expected.regex === 'string') {
    if (!isSafeRegex(expected.regex)) {
      return { matched: false, reason: 'unsafe_regex_rejected' };
    }
    const re = new RegExp(expected.regex, expected.flags || '');
    const rawStr = String(actual ?? '');
    let matched = re.test(rawStr);
    if (!matched && normalizeText && typeof actual === 'string') {
      const normPat = normalizeMultilingualText(expected.regex, targetLanguage);
      if (isSafeRegex(normPat)) {
        const normRe = new RegExp(normPat, expected.flags || '');
        matched = normRe.test(normalizeMultilingualText(actual, targetLanguage));
      }
    }
    return {
      matched,
      reason: matched ? 'Regex matched' : `Did not match /${expected.regex}/${expected.flags || ''}`,
    };
  }

  // Regex literal string form: "/pattern/flags" (e.g., /notion/i, /.{15,}/s)
  const regexMeta = parseRegexLiteral(expected, { returnMeta: true });
  if (regexMeta) {
    if (regexMeta.unsafe) {
      return { matched: false, reason: 'unsafe_regex_rejected' };
    }
    if (typeof actual !== 'string') {
      return {
        matched: false,
        reason: `Expected string matching ${expected}, got ${typeof actual}`,
      };
    }
    let matched = regexMeta.regex.test(actual);
    if (!matched && normalizeText) {
      const normPattern = normalizeMultilingualText(regexMeta.pattern, targetLanguage);
      try {
        if (isSafeRegex(normPattern)) {
          const normRe = new RegExp(normPattern, regexMeta.flags);
          matched = normRe.test(normalizeMultilingualText(actual, targetLanguage));
        }
      } catch {
        matched = regexMeta.regex.test(normalizeMultilingualText(actual, targetLanguage));
      }
    }
    return {
      matched,
      reason: matched ? 'Regex matched' : `Did not match ${expected}`,
    };
  }

  // Arrays (order-insensitive match for string arrays such as referenced_urls)
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      return { matched: false, reason: 'Expected an array' };
    }
    if (expected.length !== actual.length) {
      return { matched: false, reason: `Array length ${actual.length} !== ${expected.length}` };
    }
    if (expected.every((v) => typeof v === 'string') && actual.every((v) => typeof v === 'string')) {
      const sExp = expected.map(prep).sort();
      const sAct = actual.map(prep).sort();
      const matched = sExp.every((v, i) => v === sAct[i]);
      return { matched, reason: matched ? 'Array matches' : 'Array elements differ' };
    }
    const matched = deepEqual(expected, actual);
    return { matched, reason: matched ? 'Array matches' : 'Array elements differ' };
  }

  // Strings
  if (typeof expected === 'string' && typeof actual === 'string') {
    const matched = prep(actual) === prep(expected);
    return { matched, reason: matched ? 'Exact match' : 'String mismatch' };
  }

  // Primitives & nested objects
  const matched = deepEqual(expected, actual);
  return { matched, reason: matched ? 'Exact match' : 'Value mismatch' };
}

/**
 * Classify a dataset record across multiple tries:
 * - 'always hit' (green): all tries passed
 * - 'partly hit' (amber): some tries passed, some failed
 * - 'never hit' (red): 0 tries passed
 */
export function classifyRecordTries(tryResults = []) {
  if (!tryResults || tryResults.length === 0) return 'never hit';
  const passed = tryResults.filter((r) => Boolean(r.passed)).length;
  if (passed === tryResults.length) return 'always hit';
  if (passed === 0) return 'never hit';
  return 'partly hit';
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length || !ka.every((k, i) => k === kb[i])) return false;
    return ka.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

function formatVal(v) {
  if (v === undefined) return 'undefined';
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
