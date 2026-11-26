import test from 'node:test';
import assert from 'node:assert/strict';

import { LocalPotterDB } from '../src/db.mjs';
import {
  assertFreeOpenRouterModel,
  CircuitBreaker,
  COOLDOWN_AUTH_NOT_FOUND_MS,
  COOLDOWN_TRANSIENT_MS,
  isAllowedFreeOpenRouterModel,
  LLMEngine,
  RateLimitQueue,
} from '../src/llm.mjs';
import { createAppServer } from '../src/server.mjs';

test('SQLite llm_cache returns cached response on identical second call with 0 network calls', async () => {
  const db = new LocalPotterDB(':memory:');
  let fetchCalls = 0;

  const mockFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        return {
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
        };
      },
    };
  };

  const llm = new LLMEngine({
    db,
    env: { GEMINI_API_KEY: 'test-key-1', LLM_RPM_LIMIT: '0' },
    fetchImpl: mockFetch,
    queue: new RateLimitQueue({ rpmLimit: 0, maxRetries: 1, baseBackoffMs: 1 }),
  });

  const first = await llm.generate({
    provider: 'auto',
    systemPrompt: 'Return JSON',
    userPrompt: 'Hello world',
    temperature: 0,
  });
  assert.equal(first.cached, false);
  assert.equal(first.text, '{"ok":true}');
  assert.equal(fetchCalls, 1);

  const second = await llm.generate({
    provider: 'auto',
    systemPrompt: 'Return JSON',
    userPrompt: 'Hello world',
    temperature: 0,
  });
  assert.equal(second.cached, true);
  assert.equal(second.text, '{"ok":true}');
  assert.equal(fetchCalls, 1, 'Expected 0 additional API calls on cache hit');

  const stats = db.getGlobalCacheStats();
  assert.equal(stats.entries, 1);
  assert.equal(stats.totalHits, 1);

  db.close();
});

test('RateLimitQueue retries 429 with exponential backoff and rotates GEMINI_API_KEYS', async () => {
  const db = new LocalPotterDB(':memory:');
  const sleeps = [];
  const usedUrls = [];
  let attempt = 0;

  const queue = new RateLimitQueue({
    rpmLimit: 0,
    maxRetries: 3,
    baseBackoffMs: 100,
    maxBackoffMs: 1500,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    randomFn: () => 0,
  });

  const mockFetch = async (url) => {
    attempt += 1;
    usedUrls.push(url);
    if (attempt <= 2) {
      return {
        ok: false,
        status: 429,
        headers: new Headers(),
        async text() {
          return 'RESOURCE_EXHAUSTED: rate limit exceeded';
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        return {
          candidates: [{ content: { parts: [{ text: 'recovered' }] } }],
        };
      },
    };
  };

  const llm = new LLMEngine({
    db,
    env: { GEMINI_API_KEYS: 'key-alpha,key-beta', LLM_RPM_LIMIT: '0' },
    fetchImpl: mockFetch,
    queue,
  });
  // Keep a single Gemini model so retries exercise key rotation cleanly
  llm.config.providers.gemini.fallbackModels = [llm.config.providers.gemini.model];

  const res = await llm.generate({
    provider: 'gemini',
    systemPrompt: 'Sys',
    userPrompt: 'Test backoff',
  });

  assert.equal(res.text, 'recovered');
  assert.equal(attempt, 3);
  assert.deepEqual(sleeps, [100, 200]);
  assert.match(usedUrls[0], /key=key-alpha/);
  assert.match(usedUrls[1], /key=key-beta/);
  assert.match(usedUrls[2], /key=key-alpha/);

  db.close();
});

test('Auto priority order prefers fastest healthy provider: Groq > Gemini > OpenRouter > Ollama', () => {
  const e1 = new LLMEngine({ env: { GEMINI_API_KEY: 'g', GROQ_API_KEY: 'q', OPENROUTER_API_KEY: 'or' } });
  assert.equal(e1.resolveProvider('auto').provider, 'groq');

  const e2 = new LLMEngine({ env: { GEMINI_API_KEY: 'g', OPENROUTER_API_KEY: 'or' } });
  assert.equal(e2.resolveProvider('auto').provider, 'gemini');

  const e3 = new LLMEngine({ env: { OPENROUTER_API_KEY: 'or' } });
  assert.equal(e3.resolveProvider('auto').provider, 'openrouter');

  const e4 = new LLMEngine({ env: { OLLAMA_BASE_URL: 'http://127.0.0.1:11434' } });
  assert.equal(e4.resolveProvider('auto').provider, 'ollama');
});

test('Circuit Breaker trips on provider failure (10m for 404, 180s for 503) and skips failed provider in <50ms on second call', async () => {
  let fakeNow = 1_000_000;
  const breaker = new CircuitBreaker({ nowFn: () => fakeNow });

  breaker.trip('provider:test404', Object.assign(new Error('not found'), { status: 404 }));
  assert.equal(breaker.getInfo('provider:test404').remainingSec, COOLDOWN_AUTH_NOT_FOUND_MS / 1000);

  breaker.trip('provider:test503', Object.assign(new Error('high demand'), { status: 503 }));
  assert.equal(breaker.getInfo('provider:test503').remainingSec, COOLDOWN_TRANSIENT_MS / 1000);

  // Live skip benchmark: Groq fails with 503 on call 1 -> trips breaker -> call 2 skips Groq completely in <50ms
  const db = new LocalPotterDB(':memory:');
  let groqCalls = 0;
  let geminiCalls = 0;

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('api.groq.com')) {
      groqCalls += 1;
      return {
        ok: false,
        status: 503,
        headers: new Headers(),
        async text() {
          return 'Groq overloaded';
        },
      };
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      geminiCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async json() {
          return { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] };
        },
      };
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const llm = new LLMEngine({
    db,
    env: {
      GROQ_API_KEY: 'groq-secret-123456',
      GEMINI_API_KEY: 'gem-secret-123456',
    },
    fetchImpl: mockFetch,
    queue: new RateLimitQueue({ rpmLimit: 0, maxRetries: 1, baseBackoffMs: 5, maxBackoffMs: 10 }),
  });
  llm.config.providers.groq.fallbackModels = ['llama-3.3-70b-versatile'];
  llm.config.providers.gemini.fallbackModels = ['gemini-3.5-flash-lite'];

  // First call: Groq fails (1 + 1 retry = 2 calls), breaker trips, fails over to Gemini
  const first = await llm.generate({ provider: 'auto', systemPrompt: 'P', userPrompt: 'row-A' });
  assert.equal(first.provider, 'gemini');
  assert.equal(first.failoverFrom, 'groq');
  assert.equal(groqCalls, 2);
  assert.equal(geminiCalls, 1);

  // Verify provider summary exposes short HTTP error label for tooltip without any secret
  const groqInfo = llm.getProviderSummary().providers.find((p) => p.id === 'groq');
  assert.equal(groqInfo.status, 'degraded');
  assert.equal(groqInfo.last_error, 'HTTP 503');

  // Second call: Groq MUST be skipped immediately (0 additional Groq calls) in <50ms
  const t0 = Date.now();
  const second = await llm.generate({ provider: 'auto', systemPrompt: 'P', userPrompt: 'row-B' });
  const elapsedMs = Date.now() - t0;

  assert.equal(second.provider, 'gemini');
  assert.equal(groqCalls, 2, 'Tripped Groq provider must NOT be called again during cooldown');
  assert.equal(geminiCalls, 2);
  assert.ok(elapsedMs < 50, `Expected Circuit Breaker skip in <50ms, took ${elapsedMs}ms`);

  db.close();
});

test('HTTP 503 on Gemini retries and seamlessly fails over mid-round to OpenRouter while preserving cached rows', async () => {
  const db = new LocalPotterDB(':memory:');
  const calls = [];
  const sleeps = [];

  const queue = new RateLimitQueue({
    rpmLimit: 0,
    maxRetries: 1,
    baseBackoffMs: 25,
    maxBackoffMs: 1500,
    sleepFn: async (ms) => sleeps.push(ms),
    randomFn: () => 0,
  });

  const mockFetch = async (url, init) => {
    const u = String(url);
    calls.push(u);

    if (u.includes('generativelanguage.googleapis.com')) {
      const body = JSON.parse(init.body);
      const userText = body.contents[0].parts[0].text;
      if (userText === 'row-1') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          async json() {
            return { candidates: [{ content: { parts: [{ text: '{"row":1}' }] } }] };
          },
        };
      }
      return {
        ok: false,
        status: 503,
        headers: new Headers(),
        async text() {
          return 'Service Unavailable: high demand';
        },
      };
    }

    if (u.includes('openrouter.ai')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        async json() {
          return { choices: [{ message: { content: '{"row":2}' } }] };
        },
      };
    }

    throw new Error(`Unexpected URL: ${u}`);
  };

  const llm = new LLMEngine({
    db,
    env: {
      GEMINI_API_KEY: 'gem-secret-123456',
      OPENROUTER_API_KEY: 'or-secret-123456',
    },
    fetchImpl: mockFetch,
    queue,
  });
  llm.config.providers.gemini.fallbackModels = ['gemini-3.8-flash'];

  const r1 = await llm.generate({ provider: 'auto', systemPrompt: 'P', userPrompt: 'row-1' });
  assert.equal(r1.provider, 'gemini');
  assert.equal(r1.text, '{"row":1}');

  const r2 = await llm.generate({ provider: 'auto', systemPrompt: 'P', userPrompt: 'row-2' });
  assert.equal(r2.provider, 'openrouter');
  assert.equal(r2.text, '{"row":2}');
  assert.equal(r2.failoverFrom, 'gemini');
  assert.deepEqual(sleeps, [25]);

  // Row 1 must STILL hit SQLite cache (0 extra network calls) even after Gemini tripped
  const callsBeforeCacheCheck = calls.length;
  const r1Cached = await llm.generate({ provider: 'auto', systemPrompt: 'P', userPrompt: 'row-1' });
  assert.equal(r1Cached.cached, true);
  assert.equal(r1Cached.text, '{"row":1}');
  assert.equal(calls.length, callsBeforeCacheCheck);

  db.close();
});

test('OpenRouter strictly blocks non-free models ($0.00 guardrail) and rotates :free fallback models on 404/429', async () => {
  assert.equal(isAllowedFreeOpenRouterModel('openrouter/free'), true);
  assert.equal(isAllowedFreeOpenRouterModel('meta-llama/llama-3.3-70b-instruct:free'), true);
  assert.equal(isAllowedFreeOpenRouterModel('openai/gpt-4o'), false);
  assert.equal(isAllowedFreeOpenRouterModel('anthropic/claude-3.5-sonnet'), false);

  assert.throws(
    () => assertFreeOpenRouterModel('openai/gpt-4o'),
    (err) => err.code === 'PAID_MODEL_BLOCKED'
  );

  const db = new LocalPotterDB(':memory:');
  const attemptedModels = [];

  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    attemptedModels.push(body.model);
    if (attemptedModels.length === 1) {
      return {
        ok: false,
        status: 404,
        headers: new Headers(),
        async text() {
          return 'No endpoints found for model';
        },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      async json() {
        return { choices: [{ message: { content: 'free-model-ok' } }] };
      },
    };
  };

  const llm = new LLMEngine({
    db,
    env: {
      OPENROUTER_API_KEY: 'sk-or-v1-testsecret999999',
      OPENROUTER_MODEL: 'meta-llama/llama-3.3-70b-instruct:free',
    },
    fetchImpl: mockFetch,
    queue: new RateLimitQueue({ rpmLimit: 0, maxRetries: 0, baseBackoffMs: 1 }),
  });

  await assert.rejects(
    () =>
      llm.generate({
        provider: 'openrouter',
        model: 'openai/gpt-4o-mini',
        systemPrompt: 'Hi',
        userPrompt: 'Test',
      }),
    (err) => err.code === 'PAID_MODEL_BLOCKED'
  );
  assert.equal(attemptedModels.length, 0);

  const okRes = await llm.generate({
    provider: 'openrouter',
    systemPrompt: 'Hi',
    userPrompt: 'Test rotation',
  });
  assert.equal(okRes.text, 'free-model-ok');
  assert.equal(attemptedModels.length, 2);
  assert.ok(attemptedModels.every((m) => isAllowedFreeOpenRouterModel(m)));

  db.close();
});

test('Status endpoints never leak API keys and startup resets stale running states to stopped', async () => {
  const secretGemini = 'AIzaSySUPERSECRETKEY1234567890';
  const secretGroq = 'gsk_SUPERSECRETGROQ9876543210';
  const secretOR = 'sk-or-v1-SUPERSECRETOR555555555';

  const { server, db, llm } = createAppServer({
    dbPath: ':memory:',
    env: {
      GEMINI_API_KEY: secretGemini,
      GROQ_API_KEY: secretGroq,
      OPENROUTER_API_KEY: secretOR,
      OLLAMA_BASE_URL: 'http://127.0.0.1:1',
    },
  });

  // Verify resetStaleRunningStates resets running campaigns/rounds to stopped
  const camp = db.createCampaign({
    name: 'Stale Run Test',
    originPrompt: 'Test',
    rows: [
      { id: '1', split: 'train', input: 'a', expected: 'a' },
      { id: '2', split: 'holdout', input: 'b', expected: 'b' },
    ],
  });
  db.updateCampaign(camp.id, { status: 'running' });
  db.upsertRound({ campaignId: camp.id, roundNumber: 0, status: 'running' });
  const resetInfo = db.resetStaleRunningStates();
  assert.equal(resetInfo.campaignsReset, 1);
  assert.equal(resetInfo.roundsReset, 1);
  assert.equal(db.getCampaign(camp.id).status, 'stopped');

  const summaryJson = JSON.stringify(llm.getProviderSummary());
  for (const leak of [secretGemini, secretGroq, secretOR, 'AIzaSy', 'gsk_', 'sk-or-v1-']) {
    assert.equal(summaryJson.includes(leak), false, `Provider summary leaked secret fragment: ${leak}`);
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    const bodyText = await res.text();

    for (const leak of [secretGemini, secretGroq, secretOR, 'AIzaSy', 'gsk_', 'sk-or-v1-']) {
      assert.equal(bodyText.includes(leak), false, `/api/health leaked secret fragment: ${leak}`);
    }

    const parsed = JSON.parse(bodyText);
    assert.equal(parsed.llm.detection.gemini, 'detected');
    assert.equal(parsed.llm.detection.groq, 'detected');
    assert.equal(parsed.llm.detection.openrouter, 'detected');
    assert.equal(parsed.llm.detection.ollama, 'missing');
    assert.equal(parsed.llm.spend_usd, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
