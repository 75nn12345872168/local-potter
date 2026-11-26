import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyRecordTries,
  evaluateOutput,
  inferEvalConfig,
} from '../src/evaluators.mjs';

const evalConfig = {
  expectJson: true,
  strictKeys: true,
  requiredKeys: ['category', 'severity', 'requires_escalation', 'referenced_urls'],
  types: {
    category: 'string',
    severity: 'string',
    requires_escalation: 'boolean',
    referenced_urls: 'array',
  },
  enums: {
    category: ['billing', 'security', 'bug', 'account', 'performance', 'feature_request'],
    severity: ['critical', 'high', 'medium', 'low'],
  },
};

test('valid_json gate passes strict JSON and rejects markdown-fenced JSON', () => {
  const input = 'Invoice issue at https://billing.acme.io/inv/1';
  const expected = {
    category: 'billing',
    severity: 'high',
    requires_escalation: true,
    referenced_urls: ['https://billing.acme.io/inv/1'],
  };

  const good = evaluateOutput({
    rawOutput: JSON.stringify(expected),
    input,
    expected,
    config: evalConfig,
  });
  assert.equal(good.passed, true);
  assert.equal(good.gates.valid_json.passed, true);
  assert.equal(good.gates.schema_match.passed, true);
  assert.equal(good.gates.no_hallucinated_urls.passed, true);
  assert.equal(good.gates.exact_or_regex_match.passed, true);

  const fenced = evaluateOutput({
    rawOutput: '```json\n' + JSON.stringify(expected) + '\n```',
    input,
    expected,
    config: evalConfig,
  });
  assert.equal(fenced.passed, false);
  assert.equal(fenced.gates.valid_json.passed, false);
  assert.match(fenced.gates.valid_json.reason, /markdown code fences/i);
});

test('schema_match rejects missing keys, unexpected keys, and invalid enum values', () => {
  const input = 'App is slow today.';
  const expected = {
    category: 'performance',
    severity: 'medium',
    requires_escalation: false,
    referenced_urls: [],
  };

  const badEnum = evaluateOutput({
    rawOutput: JSON.stringify({
      category: 'slowness_invalid',
      severity: 'medium',
      requires_escalation: false,
      referenced_urls: [],
      extra_field: true,
    }),
    input,
    expected,
    config: evalConfig,
  });

  assert.equal(badEnum.passed, false);
  assert.equal(badEnum.gates.valid_json.passed, true);
  assert.equal(badEnum.gates.schema_match.passed, false);
  assert.match(badEnum.gates.schema_match.reason, /Unexpected extra keys/);
  assert.match(badEnum.gates.schema_match.reason, /not in allowed enum/);
});

test('no_hallucinated_urls rejects fabricated URLs not verbatim in input', () => {
  const input = 'My dashboard is crashing when exporting reports.';
  const expected = {
    category: 'bug',
    severity: 'high',
    requires_escalation: false,
    referenced_urls: [],
  };

  const fabricated = evaluateOutput({
    rawOutput: JSON.stringify({
      category: 'bug',
      severity: 'high',
      requires_escalation: false,
      referenced_urls: ['https://help.fake-support.com/crash'],
    }),
    input,
    expected,
    config: evalConfig,
  });

  assert.equal(fabricated.passed, false);
  assert.equal(fabricated.gates.no_hallucinated_urls.passed, false);
  assert.deepEqual(fabricated.gates.no_hallucinated_urls.hallucinated, [
    'https://help.fake-support.com/crash',
  ]);
});

test('exact_or_regex_match supports regex expected values and multi-try hit classification', () => {
  const res = evaluateOutput({
    rawOutput: JSON.stringify({ ticket: 'INC-2026-991' }),
    input: 'Incident 991',
    expected: { ticket: '/^INC-\\d{4}-\\d+$/' },
    config: {
      expectJson: true,
      requiredKeys: ['ticket'],
      strictKeys: true,
    },
  });
  assert.equal(res.passed, true);
  assert.equal(res.gates.exact_or_regex_match.passed, true);

  assert.equal(classifyRecordTries([{ passed: true }, { passed: true }]), 'always hit');
  assert.equal(classifyRecordTries([{ passed: true }, { passed: false }]), 'partly hit');
  assert.equal(classifyRecordTries([{ passed: false }, { passed: false }]), 'never hit');

  const inferred = inferEvalConfig([
    { expected: { category: 'bug', severity: 'high', ok: true } },
    { expected: { category: 'billing', severity: 'low', ok: false } },
  ]);
  assert.equal(inferred.expectJson, true);
  assert.deepEqual(inferred.requiredKeys.sort(), ['category', 'ok', 'severity']);
  assert.deepEqual(inferred.enums.category, ['billing', 'bug']);
});

test('/pattern/flags regex matching works alongside strict exact strings and strict 8-key schema_match', () => {
  const dataset = [
    {
      expected: {
        tool_name: '/notion/i',
        summary: '/.{15,}/s',
        intent_type: 'explicit',
        confidence: 'high',
        status: 'unknown',
        source: 'web',
        needs_followup: false,
        referenced_urls: [],
      },
    },
    {
      expected: {
        tool_name: 'unknown',
        summary: '/.{15,}/s',
        intent_type: 'implicit',
        confidence: 'low',
        status: 'unknown',
        source: 'mobile',
        needs_followup: true,
        referenced_urls: [],
      },
    },
  ];

  const cfg = inferEvalConfig(dataset);
  assert.equal(cfg.requiredKeys.length, 8);
  assert.equal(cfg.strictKeys, true);
  // Fields with /pattern/flags must NOT be turned into closed literal enums
  assert.equal(cfg.enums.tool_name, undefined);
  assert.equal(cfg.enums.summary, undefined);
  // Plain enum fields still get strict enums
  assert.deepEqual(cfg.enums.intent_type, ['explicit', 'implicit']);
  assert.deepEqual(cfg.enums.confidence, ['high', 'low']);

  // 1. Valid output matching /notion/i, multiline /.{15,}/s, and exact strings passes all gates
  const passing = evaluateOutput({
    rawOutput: JSON.stringify({
      tool_name: 'Notion Workspace',
      summary: 'Line one summary\nwith more than 15 chars.',
      intent_type: 'explicit',
      confidence: 'high',
      status: 'unknown',
      source: 'web',
      needs_followup: false,
      referenced_urls: [],
    }),
    input: 'Export from Notion',
    expected: dataset[0].expected,
    config: cfg,
  });
  assert.equal(passing.passed, true);
  assert.equal(passing.gates.schema_match.passed, true);
  assert.equal(passing.gates.exact_or_regex_match.passed, true);

  // 2. Failing regex (/notion/i or /.{15,}/s) or non-exact plain string ("high" vs "High") fails exact_or_regex_match
  const badValues = evaluateOutput({
    rawOutput: JSON.stringify({
      tool_name: 'Slack',
      summary: 'Too short',
      intent_type: 'explicit',
      confidence: 'High',
      status: 'unknown',
      source: 'web',
      needs_followup: false,
      referenced_urls: [],
    }),
    input: 'Export from Notion',
    expected: dataset[0].expected,
    config: cfg,
  });
  assert.equal(badValues.passed, false);
  assert.equal(badValues.gates.exact_or_regex_match.passed, false);

  // 3. Forbidden extra key alongside all 8 required keys MUST fail schema_match
  const withExtraKey = evaluateOutput({
    rawOutput: JSON.stringify({
      tool_name: 'Notion',
      summary: 'Detailed multiline\nsummary exceeding fifteen characters.',
      intent_type: 'explicit',
      confidence: 'high',
      status: 'unknown',
      source: 'web',
      needs_followup: false,
      referenced_urls: [],
      forbidden_extra: 'nope',
    }),
    input: 'Export from Notion',
    expected: dataset[0].expected,
    config: cfg,
  });
  assert.equal(withExtraKey.passed, false);
  assert.equal(withExtraKey.gates.schema_match.passed, false);
  assert.match(withExtraKey.gates.schema_match.reason, /Unexpected extra keys: forbidden_extra/);
});
