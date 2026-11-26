import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LocalPotterDB } from '../src/db.mjs';
import {
  buildJudgePrompt,
  evaluateWithRubric,
  pickJudgeProvider,
} from '../src/judge.mjs';
import { LLMEngine, RateLimitQueue } from '../src/llm.mjs';
import {
  checkAntiBloat,
  computeFixedRegressed,
  PromptOptimizer,
} from '../src/optimizer.mjs';
import { createAppServer } from '../src/server.mjs';

test('(a) Binary rubric judge enforces reason-before-pass, anti-verbosity guard, fractional 4/5 = 0.8 scoring, malformed-JSON retry, and cross-model selection', async () => {
  const criteria = [
    'Identifies SQL injection risk',
    'Recommends parameterized queries',
    'Explains why string concatenation fails',
    'Mentions input validation',
    'Includes unit test suggestion',
  ];

  // 1. Verify anti-verbosity guard & reason-before-verdict instructions in prompt
  const prompt = buildJudgePrompt({
    input: 'Audit: db.query("SELECT * FROM users WHERE id = " + req.params.id)',
    output: 'SQL injection risk via string concatenation. Use parameterized queries and validate req.params.id.',
    criteria,
  });
  assert.match(prompt.systemPrompt, /ANTI-VERBOSITY GUARD/i);
  assert.match(prompt.systemPrompt, /Do NOT reward length/i);
  assert.match(prompt.systemPrompt, /reason.*BEFORE.*pass/i);

  // 2. Verify 1-retry on malformed JSON + fractional 4/5 = 0.8 scoring + temperature 0
  let calls = 0;
  let seenTemp = null;
  const result = await evaluateWithRubric({
    input: 'Audit query',
    output: 'Use parameterized queries and validate input.',
    criteria,
    generatorProvider: 'groq',
    llmCall: async (args) => {
      calls += 1;
      seenTemp = args.temperature;
      if (calls === 1) {
        return { text: 'NOT VALID JSON {', provider: 'gemini', model: 'gemini-3.5-flash-lite', cached: false };
      }
      return {
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        cached: false,
        text: JSON.stringify({
          results: [
            { criterion: criteria[0], reason: 'Explicitly identifies SQL injection.', pass: true },
            { criterion: criteria[1], reason: 'Recommends parameterized queries.', pass: true },
            { criterion: criteria[2], reason: 'Explains string concatenation flaw.', pass: true },
            { criterion: criteria[3], reason: 'Mentions input validation.', pass: true },
            { criterion: criteria[4], reason: 'No unit test suggestion present.', pass: false },
          ],
        }),
      };
    },
  });

  assert.equal(calls, 2, 'Judge should retry once on malformed JSON');
  assert.equal(seenTemp, 0, 'Judge must force temperature: 0');
  assert.equal(result.score, 0.8);
  assert.equal(result.passedCount, 4);
  assert.equal(result.totalCriteria, 5);
  assert.equal(result.allPassed, false);
  assert.equal(result.judgeProvider, 'gemini');
  assert.ok(result.results.every((r) => r.reasonBeforePass === true));
  assert.equal(result.failureReasons.length, 1);

  // 3. Cross-model provider selection: groq generates -> gemini or openrouter judges
  const llmMulti = new LLMEngine({
    env: {
      GROQ_API_KEY: 'groq-k',
      GEMINI_API_KEY: 'gem-k',
      OPENROUTER_API_KEY: 'or-k',
    },
  });
  const judgeForGroq = pickJudgeProvider({ llm: llmMulti, generatorProvider: 'groq' });
  assert.notEqual(judgeForGroq, 'groq');
  assert.ok(['gemini', 'openrouter'].includes(judgeForGroq));

  const judgeForGemini = pickJudgeProvider({ llm: llmMulti, generatorProvider: 'gemini' });
  assert.notEqual(judgeForGemini, 'gemini');
  assert.ok(['groq', 'openrouter'].includes(judgeForGemini));

  // Single-provider fallback when only Groq is configured
  const llmSingle = new LLMEngine({ env: { GROQ_API_KEY: 'groq-k' } });
  assert.equal(pickJudgeProvider({ llm: llmSingle, generatorProvider: 'groq' }), 'groq');
});

test('(b) +Fixed / -Regressed tracking and anti-bloat length ceiling guard', () => {
  const originEvals = [
    { row_id: 1, score: 0.4, passed: false },
    { row_id: 2, score: 0.8, passed: false },
    { row_id: 3, score: 1.0, passed: true },
    { row_id: 4, score: 0.5, passed: false },
  ];
  const candEvals = [
    { row_id: 1, score: 1.0, passed: true }, // fixed
    { row_id: 2, score: 1.0, passed: true }, // fixed
    { row_id: 3, score: 0.6, passed: false }, // regressed
    { row_id: 4, score: 0.5, passed: false }, // unchanged
  ];

  const delta = computeFixedRegressed(originEvals, candEvals);
  assert.equal(delta.fixed, 2);
  assert.equal(delta.regressed, 1);
  assert.equal(delta.unchanged, 1);

  // Anti-bloat ceiling: Math.max(origin.length * 1.5, origin.length + 350)
  const shortOrigin = 'Audit the code for bugs concisely.'; // 34 chars -> ceiling 384
  const okCand = 'x'.repeat(384);
  const bloatedCand = 'x'.repeat(500);
  assert.equal(checkAntiBloat(okCand, shortOrigin).bloated, false);
  assert.equal(checkAntiBloat(okCand, shortOrigin).maxAllowedLength, 384);
  assert.equal(checkAntiBloat(bloatedCand, shortOrigin).bloated, true);
  assert.ok(checkAntiBloat(bloatedCand, shortOrigin).penaltyPct > 0);

  const longOrigin = 'a'.repeat(1000); // 1000 chars -> ceiling 1500
  assert.equal(checkAntiBloat('a'.repeat(1500), longOrigin).maxAllowedLength, 1500);
  assert.equal(checkAntiBloat('a'.repeat(1500), longOrigin).bloated, false);
  assert.equal(checkAntiBloat('a'.repeat(1501), longOrigin).bloated, true);
});

test('(c) PATCH /api/campaigns/:id/rubric succeeds when unlocked and returns 409 when locked; POST /api/generate-rubric-setup returns criteria and cases', async () => {
  const { server, db } = createAppServer({ dbPath: ':memory:', env: {} });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Test Smart Setup endpoint using simulator
    const setupRes = await fetch(`${baseUrl}/api/generate-rubric-setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        campaignGoal: 'Audit Node.js handlers for security risks concisely',
        originPrompt: 'Audit this handler.',
        count: 6,
        provider: 'simulator',
      }),
    });
    assert.equal(setupRes.status, 200);
    const setupData = await setupRes.json();
    assert.ok(Array.isArray(setupData.criteria) && setupData.criteria.length >= 3);
    assert.equal(setupData.cases.length, 6);

    // 2. Create rubric_judge campaign (rubric_locked starts at 0 / false)
    const createRes = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Code Audit Rubric Test',
        eval_mode: 'rubric_judge',
        campaign_goal: 'Audit code cleanly',
        origin_prompt: 'Review this code.',
        rubric_criteria: setupData.criteria,
        dataset: setupData.cases,
        provider: 'simulator',
        target_rounds: 1,
        candidates_per_round: 2,
        tries_per_record: 1,
      }),
    });
    assert.equal(createRes.status, 201);
    const { campaign } = await createRes.json();
    assert.equal(campaign.eval_mode, 'rubric_judge');
    assert.equal(campaign.rubric_locked, false);

    // 3. PATCH succeeds while rubric_locked === 0
    const patchOk = await fetch(`${baseUrl}/api/campaigns/${campaign.id}/rubric`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rubricCriteria: ['Finds concrete bug', 'Gives actionable fix', 'No fluff'],
      }),
    });
    assert.equal(patchOk.status, 200);
    const patchedBody = await patchOk.json();
    assert.deepEqual(patchedBody.campaign.rubric_criteria, [
      'Finds concrete bug',
      'Gives actionable fix',
      'No fluff',
    ]);

    // 4. Lock rubric (simulating Round 1 start) -> PATCH MUST return HTTP 409
    db.updateCampaign(campaign.id, { rubric_locked: 1 });
    const patchLocked = await fetch(`${baseUrl}/api/campaigns/${campaign.id}/rubric`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rubricCriteria: ['Attempt after lock'] }),
    });
    assert.equal(patchLocked.status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('(d) Zero Holdout OOS leakage in rubric_judge optimization, Round 1 locks rubric, and Leader promotion works', async () => {
  const db = new LocalPotterDB(':memory:');
  const optimizerPromptsSeen = [];
  const baseLlm = new LLMEngine({
    db,
    env: {},
    queue: new RateLimitQueue({ rpmLimit: 0, maxRetries: 0, baseBackoffMs: 1 }),
  });

  const origGen = baseLlm.generate.bind(baseLlm);
  baseLlm.generate = async (args) => {
    if (args.purpose === 'optimizer') {
      optimizerPromptsSeen.push(args.userPrompt);
    }
    return origGen(args);
  };

  const optimizer = new PromptOptimizer({ db, llm: baseLlm });
  const cases = [
    { id: 'c-01', input: 'UNIQUE_CASE_ALPHA payment timeout handler swallows errors' },
    { id: 'c-02', input: 'UNIQUE_CASE_BETA jwt stored in localStorage security review' },
    { id: 'c-03', input: 'UNIQUE_CASE_GAMMA sql join without indexes on 5M rows' },
    { id: 'c-04', input: 'UNIQUE_CASE_DELTA missing rate limiting on login API' },
    { id: 'c-05', input: 'UNIQUE_CASE_EPSILON unescaped markdown comment XSS risk' },
    { id: 'c-06', input: 'UNIQUE_CASE_ZETA contradictory requirements edge case' },
  ];

  const campaign = optimizer.createCampaignFromDataset({
    name: 'Open-Text Rubric E2E',
    evalMode: 'rubric_judge',
    campaignGoal: 'Identify concrete risks and provide actionable fix steps concisely.',
    originPrompt: 'Look at this.',
    rubricCriteria: [
      'Identifies specific risk/issue from input',
      'Provides actionable fix steps',
      'Includes concise evidence checklist',
    ],
    dataset: cases,
    provider: 'simulator',
    targetRounds: 1,
    candidatesPerRound: 2,
    triesPerRecord: 1,
    splitSeed: 42,
  });

  const holdoutRows = db.getDatasetRows(campaign.id, 'holdout');
  assert.ok(holdoutRows.length >= 2);

  // Step Round 0 -> rubric remains unlocked for user calibration
  const afterR0 = await optimizer.run(campaign.id, { mode: 'step' });
  assert.equal(afterR0.rubric_locked, false, 'Rubric must remain unlocked after Round 0');

  // Step Round 1 -> rubric locks automatically, candidates evaluated, Leader promoted
  const afterR1 = await optimizer.run(campaign.id, { mode: 'step' });
  assert.equal(afterR1.status, 'completed');
  assert.equal(afterR1.rubric_locked, true, 'Rubric must lock once Round 1 starts');
  assert.ok(afterR1.leader.train_score > afterR1.origin.train_score);
  assert.ok(afterR1.leader.train_fixed > 0);
  assert.equal(afterR1.leader.train_regressed, 0);

  // STRICT ZERO HOLDOUT OOS LEAKAGE CHECK
  assert.equal(optimizerPromptsSeen.length, 1);
  for (const hRow of holdoutRows) {
    assert.equal(
      optimizerPromptsSeen[0].includes(hRow.record_id),
      false,
      `Holdout record_id ${hRow.record_id} leaked into rubric optimizer prompt!`
    );
    assert.equal(
      optimizerPromptsSeen[0].includes(hRow.input.slice(0, 20)),
      false,
      `Holdout input ${hRow.input.slice(0, 20)} leaked into rubric optimizer prompt!`
    );
  }

  db.close();
});

test('(e) Backward compatibility: migrating pre-Phase-1 DB preserves existing structured_json campaigns untouched', () => {
  const tmpFile = path.join(os.tmpdir(), `localpotter-compat-${Date.now()}.db`);
  try {
    // Create a legacy DB without eval_mode/campaign_goal/rubric_criteria/rubric_locked columns
    const legacy = new DatabaseSync(tmpFile);
    legacy.exec(`
      CREATE TABLE campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        origin_prompt TEXT NOT NULL,
        eval_config_json TEXT NOT NULL DEFAULT '{}',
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
      INSERT INTO campaigns (name, origin_prompt) VALUES ('PainSignals V2', 'Extract pain signals JSON');
    `);
    legacy.close();

    // Open with LocalPotterDB -> idempotent migration runs cleanly
    const db = new LocalPotterDB(tmpFile);
    const list = db.listCampaigns();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'PainSignals V2');
    assert.equal(list[0].eval_mode, 'structured_json');
    assert.equal(list[0].rubric_locked, false);
    assert.deepEqual(list[0].rubric_criteria, []);
    db.close();
  } finally {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(tmpFile + suffix);
      } catch {
        // ignore
      }
    }
  }
});
