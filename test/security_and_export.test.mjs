import test from 'node:test';
import assert from 'node:assert/strict';

import { evaluateOutput, isSafeRegex } from '../src/evaluators.mjs';
import {
  buildExportSnippets,
  createAppServer,
  getClientIp,
  signWorkspaceId,
  verifyWorkspaceToken,
} from '../src/server.mjs';
import { getRuntimeConfig } from '../src/env.mjs';
import { SUPPORTED_LANGS, TRANSLATIONS } from '../public/i18n.js';

function extractCookiePair(res) {
  const sc = res.headers.get('set-cookie') || '';
  return sc.split(';')[0] || '';
}

test('(a) Workspace isolation in PUBLIC_MODE=1 (404 across workspaces) and legacy local visibility when PUBLIC_MODE!==1', async () => {
  // Verify HMAC cookie signing & tamper rejection
  const secret = 'test-secret-0123456789abcdef';
  const signed = signWorkspaceId('ws_12345678-aaaa', secret);
  assert.equal(verifyWorkspaceToken(signed, secret), 'ws_12345678-aaaa');
  assert.equal(verifyWorkspaceToken(`${signed}dead`, secret), null);

  // 1. PUBLIC_MODE=1 isolation
  const pub = createAppServer({
    dbPath: ':memory:',
    env: { PUBLIC_MODE: '1', WORKSPACE_SECRET: secret },
  });
  await new Promise((r) => pub.server.listen(0, '127.0.0.1', r));
  const pubUrl = `http://127.0.0.1:${pub.server.address().port}`;

  try {
    // Visitor A creates a campaign and gets signed lp_ws cookie
    const resA = await fetch(`${pubUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Workspace A Private Campaign',
        origin_prompt: 'Classify text as JSON.',
        dataset: [
          { id: '1', input: 'hello', expected: { ok: true } },
          { id: '2', input: 'world', expected: { ok: false } },
        ],
        provider: 'simulator',
      }),
    });
    assert.equal(resA.status, 201);
    const cookieA = extractCookiePair(resA);
    assert.match(cookieA, /^lp_ws=ws_/);
    const { campaign: campA } = await resA.json();

    // Visitor B (no cookie -> brand-new isolated workspace) MUST NOT see A's campaign
    const listB = await fetch(`${pubUrl}/api/campaigns`);
    const cookieB = extractCookiePair(listB);
    assert.notEqual(cookieA, cookieB);
    const listBData = await listB.json();
    assert.equal(listBData.campaigns.length, 0);

    // Visitor B gets 404 on GET, DELETE, export, and run against Visitor A's campaign
    const getB = await fetch(`${pubUrl}/api/campaigns/${campA.id}`, {
      headers: { Cookie: cookieB },
    });
    assert.equal(getB.status, 404);

    const expB = await fetch(`${pubUrl}/api/campaigns/${campA.id}/export`, {
      headers: { Cookie: cookieB },
    });
    assert.equal(expB.status, 404);

    const delB = await fetch(`${pubUrl}/api/campaigns/${campA.id}`, {
      method: 'DELETE',
      headers: { Cookie: cookieB },
    });
    assert.equal(delB.status, 404);

    // Visitor A can still access its own campaign cleanly
    const getA = await fetch(`${pubUrl}/api/campaigns/${campA.id}`, {
      headers: { Cookie: cookieA },
    });
    assert.equal(getA.status, 200);
  } finally {
    await new Promise((r) => pub.server.close(r));
    pub.db.close();
  }

  // 2. Local Mode (PUBLIC_MODE !== '1'): legacy 'local' campaigns remain immediately visible
  const loc = createAppServer({ dbPath: ':memory:', env: {} });
  loc.db.createCampaign({
    name: 'Legacy Local Campaign',
    originPrompt: 'Hello',
    workspaceId: 'local',
    rows: [
      { id: '1', split: 'train', input: 'a', expected: 'a' },
      { id: '2', split: 'holdout', input: 'b', expected: 'b' },
    ],
  });
  await new Promise((r) => loc.server.listen(0, '127.0.0.1', r));
  const locUrl = `http://127.0.0.1:${loc.server.address().port}`;
  try {
    const res = await fetch(`${locUrl}/api/campaigns`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.campaigns.length, 1);
    assert.equal(data.campaigns[0].name, 'Legacy Local Campaign');
  } finally {
    await new Promise((r) => loc.server.close(r));
    loc.db.close();
  }
});

test('(b) BYOK headers pass in-memory (never persisted to DB) and bypass PUBLIC_MODE free-pool 429 quotas', async () => {
  const seenAuthHeaders = [];
  const pub = createAppServer({
    dbPath: ':memory:',
    env: {
      PUBLIC_MODE: '1',
      WORKSPACE_SECRET: 'quota-test-secret-0123456789',
      FREE_DAILY_SETUPS_PER_WS: '1',
      FREE_DAILY_RUNS_PER_WS: '1',
      GROQ_API_KEY: 'gsk_server_pool_key_9999',
    },
  });

  // Replace fetchImpl on llm to capture outgoing Authorization headers without hitting network
  pub.llm.fetchImpl = async (url, init) => {
    const auth = init?.headers?.Authorization || '';
    seenAuthHeaders.push(auth);
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  criteria: ['Check 1', 'Check 2', 'Check 3'],
                  cases: [
                    { id: 'case-01', input: 'Sample 1' },
                    { id: 'case-02', input: 'Sample 2' },
                  ],
                }),
              },
            },
          ],
        };
      },
    };
  };

  await new Promise((r) => pub.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${pub.server.address().port}`;

  try {
    // Call 1 (Free Pool, no BYOK) -> allowed (uses 1/1 daily setup quota)
    const r1 = await fetch(`${baseUrl}/api/generate-rubric-setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ campaignGoal: 'Audit API security', count: 2, provider: 'groq' }),
    });
    assert.equal(r1.status, 200);
    const cookie = extractCookiePair(r1);

    // Call 2 (same workspace, NO BYOK) -> MUST be blocked with HTTP 429 FREE_QUOTA_EXCEEDED
    const r2 = await fetch(`${baseUrl}/api/generate-rubric-setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ campaignGoal: 'Audit SQL queries', count: 2, provider: 'groq' }),
    });
    assert.equal(r2.status, 429);
    const r2Body = await r2.json();
    assert.equal(r2Body.code, 'FREE_QUOTA_EXCEEDED');

    // Call 3 (same workspace, WITH BYOK header) -> bypasses quota AND uses BYOK key in-memory
    const byokSecret = 'gsk_USER_BYOK_SECRET_XYZ12345';
    const r3 = await fetch(`${baseUrl}/api/generate-rubric-setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie,
        'x-byok-groq': byokSecret,
      },
      body: JSON.stringify({ campaignGoal: 'Audit auth flows', count: 2, provider: 'groq' }),
    });
    assert.equal(r3.status, 200);
    assert.ok(seenAuthHeaders.some((h) => h === `Bearer ${byokSecret}`));

    // Verify BYOK key was NEVER persisted anywhere in SQLite or leaked in /api/health
    const healthRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Cookie: cookie, 'x-byok-groq': byokSecret },
    });
    const healthText = await healthRes.text();
    assert.equal(healthText.includes(byokSecret), false);
    const cacheDump = JSON.stringify(pub.db.db.prepare('SELECT * FROM llm_cache').all());
    assert.equal(cacheDump.includes(byokSecret), false);
  } finally {
    await new Promise((r) => pub.server.close(r));
    pub.db.close();
  }
});

test('(c) ReDoS protection rejects nested quantifiers safely, plus server input caps (400/413) & security headers', async () => {
  // ReDoS checks
  assert.equal(isSafeRegex('(a+)+'), false);
  assert.equal(isSafeRegex('(.*)*'), false);
  assert.equal(isSafeRegex('([a-z]+)*'), false);
  assert.equal(isSafeRegex('(a|aa)+'), false);
  assert.equal(isSafeRegex('a'.repeat(251)), false);
  assert.equal(isSafeRegex('/notion/i'.slice(1, -2)), true);
  assert.equal(isSafeRegex('.{15,}'), true);

  const evUnsafe = evaluateOutput({
    rawOutput: JSON.stringify({ text: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa!' }),
    input: 'test',
    expected: { text: '/(a+)+$/' },
    config: { expectJson: true, requiredKeys: ['text'], strictKeys: true },
  });
  assert.equal(evUnsafe.passed, false);
  assert.equal(evUnsafe.diff[0].reason, 'unsafe_regex_rejected');

  // Server input caps & security headers
  const app = createAppServer({ dbPath: ':memory:', env: {} });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

    // > 50 records -> 400
    const tooManyRows = Array.from({ length: 51 }, (_, i) => ({
      id: `r-${i}`,
      input: `row ${i}`,
      expected: 'ok',
    }));
    const rRows = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ origin_prompt: 'Test', dataset: tooManyRows }),
    });
    assert.equal(rRows.status, 400);

    // > 5 rounds -> 400
    const rRounds = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        origin_prompt: 'Test',
        target_rounds: 6,
        dataset: [
          { id: '1', input: 'a', expected: 'a' },
          { id: '2', input: 'b', expected: 'b' },
        ],
      }),
    });
    assert.equal(rRounds.status, 400);

    // > 12000 prompt chars -> 400
    const rPrompt = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        origin_prompt: 'x'.repeat(12001),
        dataset: [
          { id: '1', input: 'a', expected: 'a' },
          { id: '2', input: 'b', expected: 'b' },
        ],
      }),
    });
    assert.equal(rPrompt.status, 400);

    // > 256 KB body -> 413
    const rBig = await fetch(`${baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ origin_prompt: 'ok', extra: 'a'.repeat(270 * 1024) }),
    });
    assert.equal(rBig.status, 413);
  } finally {
    await new Promise((r) => app.server.close(r));
    app.db.close();
  }
});

test('(d) Export code generator matches exact endpoint, env var, and payload schema for gemini, groq, openrouter, and ollama', async () => {
  const groqSnips = buildExportSnippets({
    promptText: 'You are a Groq prompt.',
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    campaignName: 'Test',
    leaderLabel: 'C1.1',
  });
  assert.match(groqSnips.javascript, /api\.groq\.com\/openai\/v1\/chat\/completions/);
  assert.match(groqSnips.javascript, /GROQ_API_KEY/);
  assert.match(groqSnips.javascript, /openai\/gpt-oss-20b/);
  assert.equal(groqSnips.javascript.includes('GEMINI_API_KEY'), false);
  assert.match(groqSnips.python, /api\.groq\.com\/openai\/v1\/chat\/completions/);
  assert.match(groqSnips.python, /GROQ_API_KEY/);

  const orSnips = buildExportSnippets({
    promptText: 'OpenRouter prompt',
    provider: 'openrouter',
    model: 'nvidia/nemotron-3.5-lightning:free',
    campaignName: 'Test',
    leaderLabel: 'C1.2',
  });
  assert.match(orSnips.javascript, /openrouter\.ai\/api\/v1\/chat\/completions/);
  assert.match(orSnips.javascript, /OPENROUTER_API_KEY/);
  assert.match(orSnips.python, /openrouter\.ai\/api\/v1\/chat\/completions/);
  assert.match(orSnips.python, /OPENROUTER_API_KEY/);

  const gemSnips = buildExportSnippets({
    promptText: 'Gemini prompt',
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    campaignName: 'Test',
    leaderLabel: 'Origin',
  });
  assert.match(gemSnips.javascript, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.5-flash-lite:generateContent/);
  assert.match(gemSnips.javascript, /GEMINI_API_KEY/);
  assert.match(gemSnips.python, /GEMINI_API_KEY/);

  const olSnips = buildExportSnippets({
    promptText: 'Ollama prompt',
    provider: 'ollama',
    model: 'llama3.2',
    campaignName: 'Test',
    leaderLabel: 'Origin',
  });
  assert.match(olSnips.javascript, /127\.0\.0\.1:11434\/api\/chat/);
  assert.match(olSnips.python, /127\.0\.0\.1:11434\/api\/chat/);

  // Verify live GET /api/campaigns/:id/export uses winning leader's actual provider & model (Groq)
  const app = createAppServer({ dbPath: ':memory:', env: { GEMINI_API_KEY: 'gem-key' } });
  const camp = app.db.createCampaign({
    name: 'Groq Winner Export',
    originPrompt: 'Baseline',
    rows: [
      { id: '1', split: 'train', input: 'a', expected: 'a' },
      { id: '2', split: 'holdout', input: 'b', expected: 'b' },
    ],
  });
  const rows = app.db.getDatasetRows(camp.id);
  const leader = app.db.createCandidate({
    campaignId: camp.id,
    roundNumber: 1,
    label: 'C1.1',
    promptText: 'Groq-optimized prompt',
    isLeader: true,
  });
  app.db.setLeader(camp.id, leader.id);
  app.db.recordEvaluation({
    campaignId: camp.id,
    candidateId: leader.id,
    rowId: rows[0].id,
    split: 'train',
    tryIndex: 1,
    passed: true,
    score: 1,
    servedProvider: 'groq',
    servedModel: 'openai/gpt-oss-120b',
  });

  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const res = await fetch(`${baseUrl}/api/campaigns/${camp.id}/export`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.provider, 'groq');
    assert.equal(data.model, 'openai/gpt-oss-120b');
    assert.match(data.snippets.javascript, /api\.groq\.com/);
    assert.match(data.snippets.javascript, /GROQ_API_KEY/);
    assert.equal(data.snippets.javascript.includes('GEMINI_API_KEY'), false);
  } finally {
    await new Promise((r) => app.server.close(r));
    app.db.close();
  }
});

test('(e) public/i18n.js maintains strict key parity across en, ar, and fr after Phase 3 additions', () => {
  const enKeys = Object.keys(TRANSLATIONS.en).sort();
  for (const lang of SUPPORTED_LANGS) {
    assert.deepEqual(Object.keys(TRANSLATIONS[lang]).sort(), enKeys);
    for (const k of enKeys) {
      assert.ok(typeof TRANSLATIONS[lang][k] === 'string' && TRANSLATIONS[lang][k].trim().length > 0);
    }
  }
  assert.ok(enKeys.includes('byokBtn'));
  assert.ok(enKeys.includes('roundOriginTitle'));
  assert.ok(enKeys.includes('recordsWithTries'));
});

test('(f) GET /api/health returns 200 with { ok, mode, providers } and zero leaked keys in local and public modes', async () => {
  const secretGroq = 'gsk_HEALTH_SECRET_NEVER_LEAK_999';

  // Local mode check + default host/port
  const locCfg = getRuntimeConfig({});
  assert.equal(locCfg.host, '127.0.0.1');
  assert.equal(locCfg.port, 3850);

  const loc = createAppServer({ dbPath: ':memory:', env: { GROQ_API_KEY: secretGroq } });
  await new Promise((r) => loc.server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${loc.server.address().port}/api/health`);
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.equal(raw.includes(secretGroq), false);
    assert.equal(raw.includes('gsk_'), false);
    const data = JSON.parse(raw);
    assert.equal(data.ok, true);
    assert.equal(data.mode, 'local');
    assert.equal(data.providers.groq, 'detected');
  } finally {
    await new Promise((r) => loc.server.close(r));
    loc.db.close();
  }

  // Public mode check + Render default host/port
  const pubCfg = getRuntimeConfig({ PUBLIC_MODE: '1' });
  assert.equal(pubCfg.host, '0.0.0.0');
  assert.equal(pubCfg.port, 10000);

  const pub = createAppServer({
    dbPath: ':memory:',
    env: { PUBLIC_MODE: '1', GROQ_API_KEY: secretGroq },
  });
  await new Promise((r) => pub.server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${pub.server.address().port}/api/health`);
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.equal(raw.includes(secretGroq), false);
    const data = JSON.parse(raw);
    assert.equal(data.ok, true);
    assert.equal(data.mode, 'public');
    assert.equal(data.providers.groq, 'detected');
  } finally {
    await new Promise((r) => pub.server.close(r));
    pub.db.close();
  }
});

test('(g) x-forwarded-for extracts first client IP in PUBLIC_MODE=1 and enforces per-IP quota across workspaces', async () => {
  assert.equal(
    getClientIp({ headers: { 'x-forwarded-for': '203.0.113.42, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }, true),
    '203.0.113.42'
  );
  assert.equal(
    getClientIp({ headers: { 'x-forwarded-for': '203.0.113.42' }, socket: { remoteAddress: '127.0.0.1' } }, false),
    '127.0.0.1'
  );

  // Live IP quota check: FREE_DAILY_RUNS_PER_IP=1 blocks a second workspace sharing the same forwarded IP
  const pub = createAppServer({
    dbPath: ':memory:',
    env: {
      PUBLIC_MODE: '1',
      WORKSPACE_SECRET: 'ip-quota-secret-0123456789abcdef',
      FREE_DAILY_RUNS_PER_WS: '5',
      FREE_DAILY_RUNS_PER_IP: '1',
      GROQ_API_KEY: 'gsk_pool_key_for_test',
    },
  });
  pub.llm.fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    async json() {
      return { choices: [{ message: { content: '{"ok":true}' } }] };
    },
  });

  await new Promise((r) => pub.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${pub.server.address().port}`;
  try {
    const createForIp = async (ip) => {
      const r = await fetch(`${baseUrl}/api/campaigns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({
          name: 'IP Quota Test',
          origin_prompt: 'Return JSON',
          provider: 'groq',
          target_rounds: 1,
          candidates_per_round: 1,
          tries_per_record: 1,
          dataset: [
            { id: '1', input: 'a', expected: { ok: true } },
            { id: '2', input: 'b', expected: { ok: true } },
          ],
        }),
      });
      return { cookie: extractCookiePair(r), campaign: (await r.json()).campaign };
    };

    const ws1 = await createForIp('198.51.100.7, 10.1.0.2');
    const run1 = await fetch(`${baseUrl}/api/campaigns/${ws1.campaign.id}/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: ws1.cookie,
        'x-forwarded-for': '198.51.100.7, 10.1.0.2',
      },
      body: JSON.stringify({ mode: 'step', async: false }),
    });
    assert.equal(run1.status, 200);

    // Distinct workspace (ws2) behind the SAME forwarded IP hits per-IP 429 quota
    const ws2 = await createForIp('198.51.100.7, 10.1.0.9');
    const run2 = await fetch(`${baseUrl}/api/campaigns/${ws2.campaign.id}/run`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: ws2.cookie,
        'x-forwarded-for': '198.51.100.7, 10.1.0.9',
      },
      body: JSON.stringify({ mode: 'step', async: false }),
    });
    assert.equal(run2.status, 429);
    const body2 = await run2.json();
    assert.equal(body2.scope, 'ip');
  } finally {
    await new Promise((r) => pub.server.close(r));
    pub.db.close();
  }
});

test('(h) lp_ws cookie includes Secure flag when x-forwarded-proto is https and omits it on local HTTP', async () => {
  const pub = createAppServer({
    dbPath: ':memory:',
    env: { PUBLIC_MODE: '1', WORKSPACE_SECRET: 'cookie-proto-secret-0123456789' },
  });
  await new Promise((r) => pub.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${pub.server.address().port}`;
  try {
    // Plain HTTP -> NO Secure attribute
    const httpRes = await fetch(`${baseUrl}/api/health`);
    const httpCookie = httpRes.headers.get('set-cookie') || '';
    assert.match(httpCookie, /lp_ws=/);
    assert.match(httpCookie, /HttpOnly/i);
    assert.match(httpCookie, /SameSite=Lax/i);
    assert.equal(/;\s*Secure/i.test(httpCookie), false);

    // Behind HTTPS reverse proxy (Render) -> MUST include Secure attribute
    const httpsRes = await fetch(`${baseUrl}/api/health`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    const httpsCookie = httpsRes.headers.get('set-cookie') || '';
    assert.match(httpsCookie, /lp_ws=/);
    assert.match(httpsCookie, /;\s*Secure/i);
  } finally {
    await new Promise((r) => pub.server.close(r));
    pub.db.close();
  }
});
