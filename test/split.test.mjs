import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { deterministicSplit, parseDataset } from '../src/optimizer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_PATH = path.resolve(__dirname, '..', 'examples', 'sample_complaints.json');

test('deterministicSplit produces exact 70/30 Train/Holdout split with zero leakage', () => {
  const sample = JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8'));
  assert.equal(sample.length, 12);

  const splitA = deterministicSplit(sample, { trainRatio: 0.7, seed: 42 });
  const splitB = deterministicSplit(sample, { trainRatio: 0.7, seed: 42 });

  // Exact 70/30 ratio on 12 records: Math.round(12 * 0.7) = 8 train, 4 holdout
  assert.equal(splitA.train.length, 8);
  assert.equal(splitA.holdout.length, 4);
  assert.equal(splitA.combined.length, 12);

  // Strict determinism across repeated runs
  assert.deepEqual(
    splitA.train.map((r) => r.id),
    splitB.train.map((r) => r.id)
  );
  assert.deepEqual(
    splitA.holdout.map((r) => r.id),
    splitB.holdout.map((r) => r.id)
  );

  // Zero data leakage: Train and Holdout IDs must be strictly disjoint
  const trainIds = new Set(splitA.train.map((r) => r.id));
  const holdoutIds = new Set(splitA.holdout.map((r) => r.id));
  for (const hid of holdoutIds) {
    assert.equal(trainIds.has(hid), false, `Leaked holdout ID into train: ${hid}`);
  }
  assert.equal(trainIds.size + holdoutIds.size, sample.length);
});

test('parseDataset supports both JSON and CSV formats', () => {
  const csv = [
    'id,input,expected',
    'r1,"App crashes on export","{""category"":""bug"",""severity"":""high""}"',
    'r2,"Please add dark mode","{""category"":""feature_request"",""severity"":""low""}"',
  ].join('\n');

  const rows = parseDataset(csv, 'csv');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, 'r1');
  assert.deepEqual(rows[0].expected, { category: 'bug', severity: 'high' });
  assert.equal(rows[1].id, 'r2');
  assert.deepEqual(rows[1].expected, { category: 'feature_request', severity: 'low' });
});
