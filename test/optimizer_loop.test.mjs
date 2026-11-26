import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { LocalPotterDB } from '../src/db.mjs';
import { LLMEngine, RateLimitQueue } from '../src/llm.mjs';
import { PromptOptimizer } from '../src/optimizer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_PATH = path.resolve(__dirname, '..', 'examples', 'sample_complaints.json');

test('End-to-end optimizer loop promotes better Candidate, computes Train & OOS Lift, and never leaks Holdout rows', async () => {
  const db = new LocalPotterDB(':memory:');
  const sample = JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8'));

  const optimizerPromptsSeen = [];
  const baseLlm = new LLMEngine({
    db,
    env: {},
    queue: new RateLimitQueue({ rpmLimit: 0, maxRetries: 0, baseBackoffMs: 1 }),
  });

  // Spy on generate() to capture every meta-prompt sent to the Optimizer LLM
  const origGenerate = baseLlm.generate.bind(baseLlm);
  baseLlm.generate = async (args) => {
    if (args.purpose === 'optimizer') {
      optimizerPromptsSeen.push(args.userPrompt);
    }
    return origGenerate(args);
  };

  const optimizer = new PromptOptimizer({ db, llm: baseLlm });
  const campaign = optimizer.createCampaignFromDataset({
    name: 'Complaints E2E Test',
    originPrompt: 'Classify the user complaint as JSON.',
    dataset: sample,
    provider: 'simulator',
    targetRounds: 1,
    candidatesPerRound: 2,
    triesPerRecord: 2,
    splitSeed: 42,
  });

  const holdoutRows = db.getDatasetRows(campaign.id, 'holdout');
  assert.equal(holdoutRows.length, 4);

  const detail = await optimizer.run(campaign.id, { mode: 'all' });

  assert.equal(detail.status, 'completed');
  assert.equal(detail.current_round, 1);
  assert.ok(detail.origin, 'Origin candidate exists');
  assert.ok(detail.leader, 'Leader candidate exists');
  assert.equal(detail.candidates.length, 3); // Origin + C1.1 + C1.2

  // Leader must beat Origin on Train and show positive Lift on unseen Holdout (OOS)
  assert.notEqual(detail.leader.id, detail.origin.id);
  assert.ok(
    detail.leader.train_score > detail.origin.train_score,
    `Expected leader train score (${detail.leader.train_score}) > origin (${detail.origin.train_score})`
  );
  assert.ok(
    detail.leader.holdout_lift > 0,
    `Expected positive Holdout (OOS) lift, got ${detail.leader.holdout_lift}`
  );

  // STRICT ANTI-LEAKAGE CHECK: No Holdout record_id or Holdout input text may ever appear in optimizer meta-prompt
  assert.equal(optimizerPromptsSeen.length, 1);
  for (const hRow of holdoutRows) {
    assert.equal(
      optimizerPromptsSeen[0].includes(hRow.record_id),
      false,
      `Holdout record_id ${hRow.record_id} leaked into Optimizer prompt!`
    );
    assert.equal(
      optimizerPromptsSeen[0].includes(hRow.input.slice(0, 35)),
      false,
      `Holdout input text for ${hRow.record_id} leaked into Optimizer prompt!`
    );
  }

  db.close();
});
