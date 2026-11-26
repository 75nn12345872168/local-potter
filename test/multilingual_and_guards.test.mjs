import test from 'node:test';
import assert from 'node:assert/strict';

import { LocalPotterDB } from '../src/db.mjs';
import {
  detectLanguage,
  evaluateOutput,
  normalizeMultilingualText,
  resolveTargetLanguage,
} from '../src/evaluators.mjs';
import { buildJudgePrompt, evaluateWithRubric } from '../src/judge.mjs';
import {
  buildOptimizerMetaPrompt,
  buildRubricOptimizerMetaPrompt,
  detectModelShift,
} from '../src/optimizer.mjs';
import { createAppServer } from '../src/server.mjs';
import { SUPPORTED_LANGS, t, TRANSLATIONS } from '../public/i18n.js';

test('(a) Arabic & French normalization handles tashkeel, hamza, tatweel, Arabic-Indic digits, and French accents without mutating raw output', () => {
  // Arabic normalization
  const arRaw = 'إِدَارَـةُ الفَوَاتِيرِ   رقـم ٠١٢٣٤٥٦٧٨٩ — مُسْتَشْفَى';
  const arNorm = normalizeMultilingualText(arRaw, 'ar');
  assert.equal(arNorm, 'اداره الفواتير رقم 0123456789 — مستشفي');

  // French normalization
  const frRaw = '« L’équipe d’œuvre a créé un résumé à côté où ça gêne »';
  const frNorm = normalizeMultilingualText(frRaw, 'fr');
  assert.equal(frNorm, '" L\'equipe d\'oeuvre a cree un resume a cote ou ca gene "');

  // Deterministic evaluator with normalizeText = true matches Arabic & French variants
  const arOutput = JSON.stringify({ department: 'إِدَارَـة الفواتير', ticket_no: '٤٠٢' });
  const evNormOn = evaluateOutput({
    rawOutput: arOutput,
    input: 'شكوى فواتير 402',
    expected: { department: 'اداره الفواتير', ticket_no: '402' },
    config: {
      expectJson: true,
      strictKeys: true,
      requiredKeys: ['department', 'ticket_no'],
      enums: { department: ['اداره الفواتير', 'الدعم الفني'] },
      normalizeText: true,
      targetLanguage: 'ar',
    },
  });
  assert.equal(evNormOn.passed, true);
  assert.equal(evNormOn.gates.schema_match.passed, true);
  assert.equal(evNormOn.gates.exact_or_regex_match.passed, true);
  // Raw parsed output is NOT mutated
  assert.equal(evNormOn.parsedOutput.department, 'إِدَارَـة الفواتير');
  assert.equal(evNormOn.parsedOutput.ticket_no, '٤٠٢');

  // French accent-folded regex + exact match
  const frEv = evaluateOutput({
    rawOutput: JSON.stringify({ label: 'Sécurité', note: 'L’accès réseau a échoué à Paris' }),
    input: 'Incident réseau',
    expected: { label: 'Securite', note: '/acces reseau.*echoue/i' },
    config: {
      expectJson: true,
      strictKeys: true,
      requiredKeys: ['label', 'note'],
      normalizeText: true,
      targetLanguage: 'fr',
    },
  });
  assert.equal(frEv.passed, true);

  // When normalizeText = false, strict unnormalized mismatch fails as expected
  const evNormOff = evaluateOutput({
    rawOutput: arOutput,
    input: 'شكوى',
    expected: { department: 'اداره الفواتير', ticket_no: '402' },
    config: {
      expectJson: true,
      strictKeys: true,
      requiredKeys: ['department', 'ticket_no'],
      normalizeText: false,
    },
  });
  assert.equal(evNormOff.passed, false);
});

test('(b) Language Lock instructions appear in mutator, judge, and /api/generate-rubric-setup for ar, fr, and en', async () => {
  assert.equal(detectLanguage('راجع هذا الكود بحثاً عن ثغرات أمنية'), 'ar');
  assert.equal(detectLanguage('Analysez cette requête SQL et créez un résumé clair.'), 'fr');
  assert.equal(detectLanguage('Audit this Node.js handler for bugs.'), 'en');

  assert.equal(resolveTargetLanguage('auto', 'تحليل شكاوى العملاء'), 'ar');
  assert.equal(resolveTargetLanguage('fr', 'English fallback text'), 'fr');

  // Structured mutator Language Lock
  const arOpt = buildOptimizerMetaPrompt({
    currentLeaderPrompt: 'صنّف الشكوى إلى JSON',
    trainFailures: [],
    evalConfig: {},
    roundNumber: 1,
    targetLanguage: 'ar',
  });
  assert.match(arOpt.systemPrompt, /STRICT LANGUAGE LOCK \(ARABIC/i);
  assert.match(arOpt.userPrompt, /NEVER translate an Arabic prompt into English/i);

  // Rubric mutator Language Lock (French)
  const frOpt = buildRubricOptimizerMetaPrompt({
    currentLeaderPrompt: 'Analysez le texte.',
    originPrompt: 'Analysez le texte.',
    rubricCriteria: ['Identifie le problème'],
    roundNumber: 1,
    targetLanguage: 'fr',
  });
  assert.match(frOpt.systemPrompt, /STRICT LANGUAGE LOCK \(FRENCH/i);
  assert.match(frOpt.userPrompt, /NEVER translate a French prompt into English/i);

  // Judge reason language directive
  const arJudge = buildJudgePrompt({
    input: 'اختبار',
    output: 'نتيجة',
    criteria: ['معيار 1'],
    targetLanguage: 'ar',
  });
  assert.match(arJudge.systemPrompt, /natural Arabic/i);
  assert.match(arJudge.systemPrompt, /JSON keys.*strictly in English/i);

  // Live endpoint POST /api/generate-rubric-setup captures language lock & returns targetLanguage
  const { server, db, llm } = createAppServer({ dbPath: ':memory:', env: {} });
  const capturedSetupPrompts = [];
  const origGen = llm.generate.bind(llm);
  llm.generate = async (args) => {
    if (args.purpose === 'rubric_setup') {
      capturedSetupPrompts.push(args);
    }
    return origGen(args);
  };

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    for (const [lang, goal] of [
      ['ar', 'مراجعة كود بايثون لاكتشاف الأخطاء الأمنية'],
      ['fr', 'Auditer une API Node.js pour détecter les failles de sécurité'],
      ['en', 'Audit a Node.js API for security issues'],
    ]) {
      const res = await fetch(`http://127.0.0.1:${port}/api/generate-rubric-setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          campaignGoal: goal,
          targetLanguage: lang,
          count: 4,
          provider: 'simulator',
        }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.targetLanguage, lang);
      assert.equal(data.cases.length, 4);
    }

    assert.equal(capturedSetupPrompts.length, 3);
    assert.match(capturedSetupPrompts[0].systemPrompt, /STRICT LANGUAGE LOCK \(ARABIC/i);
    assert.match(capturedSetupPrompts[1].systemPrompt, /STRICT LANGUAGE LOCK \(FRENCH/i);
    assert.match(capturedSetupPrompts[2].systemPrompt, /STRICT LANGUAGE LOCK \(ENGLISH/i);
    assert.match(capturedSetupPrompts[0].systemPrompt, /clean\/negative-control/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('(c) Clean / Negative-Control Guard is present in judge prompt and passes valid clean cases', async () => {
  const criteria = [
    'Quotes the offending line containing the SQL injection defect',
    'Suggests a parameterized query fix for the defect',
    'Explains the security risk of the defect',
  ];

  const prompt = buildJudgePrompt({
    input: 'db.query("SELECT id FROM users WHERE id = $1", [userId])',
    output: 'No defects found. The query already uses parameterized bindings ($1) safely.',
    criteria,
  });

  assert.match(prompt.systemPrompt, /CLEAN \/ NEGATIVE-CONTROL RULE/i);
  assert.match(prompt.systemPrompt, /genuinely clean\/valid and contains NO defect/i);
  assert.match(prompt.systemPrompt, /MUST be graded pass: true/i);

  const judged = await evaluateWithRubric({
    input: 'db.query("SELECT id FROM users WHERE id = $1", [userId])',
    output: 'No defects found. The query already uses parameterized bindings ($1) safely.',
    criteria,
    llmCall: async ({ systemPrompt }) => {
      assert.match(systemPrompt, /CLEAN \/ NEGATIVE-CONTROL RULE/i);
      return {
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        cached: false,
        text: JSON.stringify({
          results: criteria.map((criterion) => ({
            criterion,
            reason: 'Valid clean case: input uses parameterized query and output accurately confirms no defect.',
            pass: true,
          })),
        }),
      };
    },
  });

  assert.equal(judged.allPassed, true);
  assert.equal(judged.score, 1);
});

test('(d) Model Shift detection flags when a candidate or record ran on a different model than Origin', async () => {
  const originEvals = [
    { served_provider: 'groq', served_model: 'openai/gpt-oss-120b' },
    { served_provider: 'groq', served_model: 'openai/gpt-oss-120b' },
  ];
  const sameEvals = [{ served_provider: 'groq', served_model: 'openai/gpt-oss-120b' }];
  const failoverEvals = [
    { served_provider: 'openrouter', served_model: 'nvidia/nemotron-3.5-lightning:free' },
  ];

  const noShift = detectModelShift(originEvals, sameEvals);
  assert.equal(noShift.shifted, false);

  const shifted = detectModelShift(originEvals, failoverEvals);
  assert.equal(shifted.shifted, true);
  assert.equal(shifted.originModel, 'groq:openai/gpt-oss-120b');
  assert.equal(shifted.candidateModel, 'openrouter:nvidia/nemotron-3.5-lightning:free');

  // Verify DB getCampaignDetail exposes model_shift per candidate
  const db = new LocalPotterDB(':memory:');
  const camp = db.createCampaign({
    name: 'Model Shift Campaign',
    originPrompt: 'Test prompt',
    rows: [
      { id: 'r1', split: 'train', input: 'a', expected: 'a' },
      { id: 'r2', split: 'holdout', input: 'b', expected: 'b' },
    ],
  });
  const rows = db.getDatasetRows(camp.id);
  const origin = db.createCandidate({
    campaignId: camp.id,
    roundNumber: 0,
    label: 'Origin',
    promptText: 'Test prompt',
    isOrigin: true,
    isLeader: true,
  });
  const c1 = db.createCandidate({
    campaignId: camp.id,
    roundNumber: 1,
    label: 'C1.1',
    promptText: 'Improved prompt',
  });

  db.recordEvaluation({
    campaignId: camp.id,
    candidateId: origin.id,
    rowId: rows[0].id,
    split: 'train',
    tryIndex: 1,
    passed: true,
    score: 1,
    servedProvider: 'groq',
    servedModel: 'openai/gpt-oss-120b',
  });
  db.recordEvaluation({
    campaignId: camp.id,
    candidateId: c1.id,
    rowId: rows[0].id,
    split: 'train',
    tryIndex: 1,
    passed: true,
    score: 1,
    servedProvider: 'openrouter',
    servedModel: 'nvidia/nemotron-3.5-lightning:free',
  });

  const detail = db.getCampaignDetail(camp.id);
  const origDetail = detail.candidates.find((c) => c.is_origin);
  const c1Detail = detail.candidates.find((c) => c.label === 'C1.1');
  assert.equal(origDetail.model_shift.shifted, false);
  assert.equal(c1Detail.model_shift.shifted, true);
  assert.equal(c1Detail.model_shift.originModel, 'groq:openai/gpt-oss-120b');
  assert.equal(c1Detail.model_shift.candidateModel, 'openrouter:nvidia/nemotron-3.5-lightning:free');

  db.close();
});

test('(e) public/i18n.js maintains strict key parity across en, ar, and fr with non-empty values', () => {
  assert.deepEqual(SUPPORTED_LANGS, ['en', 'ar', 'fr']);
  const enKeys = Object.keys(TRANSLATIONS.en).sort();
  const arKeys = Object.keys(TRANSLATIONS.ar).sort();
  const frKeys = Object.keys(TRANSLATIONS.fr).sort();

  assert.deepEqual(arKeys, enKeys, 'Arabic dictionary keys must exactly match English keys');
  assert.deepEqual(frKeys, enKeys, 'French dictionary keys must exactly match English keys');

  for (const lang of SUPPORTED_LANGS) {
    for (const key of enKeys) {
      const val = TRANSLATIONS[lang][key];
      assert.equal(typeof val, 'string', `${lang}.${key} must be a string`);
      assert.ok(val.trim().length > 0, `${lang}.${key} must be non-empty`);
    }
  }

  // Verify placeholder interpolation works cleanly across all 3 languages
  assert.match(t('ar', 'modelShiftBadge', { model: 'gemini' }), /gemini/);
  assert.match(t('fr', 'modelShiftBadge', { model: 'gemini' }), /gemini/);
  assert.match(t('en', 'modelShiftBadge', { model: 'gemini' }), /gemini/);
});
