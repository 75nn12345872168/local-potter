import crypto from 'node:crypto';
import './env.mjs';
import {
  DEFAULT_GEMINI_MODELS,
  DEFAULT_GROQ_MODELS,
  DEFAULT_OPENROUTER_FREE_MODELS,
  getRuntimeConfig,
  probeOllama,
} from './env.mjs';

// Auto mode prefers the fastest healthy provider first: Groq -> Gemini -> OpenRouter (:free) -> Ollama
export const AUTO_FAILOVER_ORDER = ['groq', 'gemini', 'openrouter', 'ollama'];

export const COOLDOWN_AUTH_NOT_FOUND_MS = 10 * 60 * 1000; // 10 minutes for 401/403/404
export const COOLDOWN_TRANSIENT_MS = 180 * 1000; // 180 seconds for 429/500/502/503/504/timeout

/**
 * STRICT $0.00 GUARDRAIL for OpenRouter:
 * Only allow `openrouter/free` or models ending with `:free`.
 */
export function isAllowedFreeOpenRouterModel(modelId) {
  if (typeof modelId !== 'string') return false;
  const normalized = modelId.trim().toLowerCase();
  return normalized === 'openrouter/free' || normalized.endsWith(':free');
}

export function assertFreeOpenRouterModel(modelId) {
  if (!isAllowedFreeOpenRouterModel(modelId)) {
    const err = new Error(
      `Zero-cost guardrail blocked OpenRouter model "${modelId}". Only "openrouter/free" or models ending in ":free" are permitted ($0.00 cap).`
    );
    err.status = 400;
    err.retryable = false;
    err.code = 'PAID_MODEL_BLOCKED';
    throw err;
  }
}

/**
 * Sanitize error strings so no API key, token, or key prefix can ever leak.
 */
export function sanitizeSecrets(text) {
  return String(text || '')
    .replace(/key=[^&\s"'<>]+/gi, 'key=***')
    .replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer ***')
    .replace(/\b(sk-or-v1-[A-Za-z0-9_-]+|gsk_[A-Za-z0-9_-]+|AIza[A-Za-z0-9_-]+)\b/g, '***');
}

/**
 * Produce a short, safe error label for UI tooltips (HTTP code / timeout only, never keys).
 */
export function shortErrorLabel(err) {
  if (!err) return 'Error';
  const status = Number(err.status || err.statusCode || 0);
  if (status > 0) return `HTTP ${status}`;
  if (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout|timed out/i.test(err.message || '')) {
    return 'Timeout (20s)';
  }
  return 'Network error';
}

/**
 * Compute cooldown duration for a failure status:
 * - 401/403/404 -> 10 minutes (600s)
 * - 429/500/502/503/504/timeout/network -> 180 seconds
 */
export function computeCooldownMs(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 401 || status === 403 || status === 404) {
    return COOLDOWN_AUTH_NOT_FOUND_MS;
  }
  return COOLDOWN_TRANSIENT_MS;
}

/**
 * In-memory per-provider & per-model Circuit Breaker.
 * Tripped entries are skipped immediately in 0ms until cooldown expires.
 */
export class CircuitBreaker {
  constructor({ nowFn = () => Date.now() } = {}) {
    this.nowFn = nowFn;
    this._entries = new Map(); // key -> { openUntil, reason, status }
  }

  isOpen(key) {
    const entry = this._entries.get(key);
    if (!entry) return false;
    if (entry.openUntil > this.nowFn()) return true;
    this._entries.delete(key);
    return false;
  }

  trip(key, err, customDurationMs = null) {
    const durationMs = customDurationMs ?? computeCooldownMs(err);
    this._entries.set(key, {
      openUntil: this.nowFn() + durationMs,
      reason: shortErrorLabel(err),
      status: Number(err?.status || err?.statusCode || 0),
    });
  }

  reset(key) {
    this._entries.delete(key);
  }

  getInfo(key) {
    const entry = this._entries.get(key);
    if (!entry) return null;
    const remainingMs = entry.openUntil - this.nowFn();
    if (remainingMs <= 0) {
      this._entries.delete(key);
      return null;
    }
    return {
      open: true,
      reason: entry.reason,
      status: entry.status,
      remainingSec: Math.ceil(remainingMs / 1000),
    };
  }
}

/**
 * Rate-limit queue with optional RPM pacing and bounded exponential backoff retries.
 * Default: max 1 quick retry (<=1.5s backoff) before Circuit Breaker + failover kicks in.
 */
export class RateLimitQueue {
  constructor({
    rpmLimit = 60,
    maxRetries = 1,
    baseBackoffMs = 600,
    maxBackoffMs = 1500,
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    nowFn = () => Date.now(),
    randomFn = () => Math.random(),
  } = {}) {
    this.minIntervalMs = rpmLimit > 0 ? Math.ceil(60000 / rpmLimit) : 0;
    this.maxRetries = maxRetries;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.sleepFn = sleepFn;
    this.nowFn = nowFn;
    this.randomFn = randomFn;
    this._slotTail = Promise.resolve();
    this._lastSlotAt = 0;
  }

  async enqueue(taskFn, { maxRetries = this.maxRetries } = {}) {
    let attempt = 0;
    while (true) {
      await this._acquireSlot();
      try {
        return await taskFn({ attempt });
      } catch (err) {
        const retryable = isRetryableError(err);
        if (!retryable || attempt >= maxRetries) {
          throw err;
        }
        const retryAfterMs = Number(err?.retryAfterMs || 0);
        const expDelay = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * Math.pow(2, attempt)
        );
        const jitter = Math.floor(this.randomFn() * Math.min(150, expDelay * 0.15));
        const waitMs = Math.min(
          this.maxBackoffMs,
          Math.max(retryAfterMs, expDelay + jitter)
        );
        attempt += 1;
        await this.sleepFn(waitMs);
      }
    }
  }

  // Only paces request dispatch timestamps; allows concurrent in-flight HTTP calls!
  _acquireSlot() {
    if (this.minIntervalMs <= 0) return Promise.resolve();
    const wait = async () => {
      const now = this.nowFn();
      const elapsed = now - this._lastSlotAt;
      if (this._lastSlotAt > 0 && elapsed < this.minIntervalMs) {
        await this.sleepFn(this.minIntervalMs - elapsed);
      }
      this._lastSlotAt = this.nowFn();
    };
    const next = this._slotTail.then(wait, wait);
    this._slotTail = next.catch(() => {});
    return next;
  }
}

export function isRetryableError(err) {
  if (!err) return false;
  if (err.retryable === false) return false;
  if (err.retryable === true) return true;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const status = Number(err.status || err.statusCode || 0);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) {
    return true;
  }
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('rate limit') ||
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('high demand') ||
    msg.includes('resource_exhausted') ||
    msg.includes('overloaded') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('fetch failed')
  );
}

/**
 * Compute deterministic cache key from provider + model + prompt + input (+ options).
 */
export function buildCacheKey({
  provider,
  model,
  systemPrompt = '',
  userPrompt = '',
  temperature = 0,
  jsonMode = false,
  trySalt = '',
  workspaceScope = '',
}) {
  const payloadObj = {
    provider,
    model,
    systemPrompt,
    userPrompt,
    temperature,
    jsonMode,
    trySalt,
  };
  if (workspaceScope) {
    payloadObj.workspaceScope = workspaceScope;
  }
  return crypto.createHash('sha256').update(JSON.stringify(payloadObj)).digest('hex');
}

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

/**
 * High-speed, Zero-Cost ($0.00) Multi-Provider LLM Engine:
 * - Auto-Failover Order (fastest healthy first): Groq -> Gemini -> OpenRouter (:free ONLY) -> Ollama
 * - In-memory Circuit Breaker (10m for 401/403/404, 180s for 429/5xx/timeout, 0ms skip while open)
 * - Fast model fallback rotation per provider + max_tokens cap (900 default)
 * - 1 quick retry (<=1.5s backoff) + 20s AbortController timeout per attempt
 * - SQLite llm_cache lookup across healthy chain before any network call
 */
export class LLMEngine {
  constructor({
    db = null,
    env = process.env,
    fetchImpl = globalThis.fetch,
    queue = null,
    nowFn = () => Date.now(),
    circuitBreaker = null,
  } = {}) {
    this.db = db;
    this.config = getRuntimeConfig(env);
    this.fetchImpl = fetchImpl;
    this.nowFn = nowFn;
    this.breaker = circuitBreaker || new CircuitBreaker({ nowFn });
    this.queue =
      queue ||
      new RateLimitQueue({
        rpmLimit: this.config.rateLimit.rpmLimit,
        maxRetries: this.config.rateLimit.maxRetries,
        baseBackoffMs: this.config.rateLimit.baseBackoffMs,
        maxBackoffMs: this.config.rateLimit.maxBackoffMs,
      });
    this._keyCursors = { gemini: 0, groq: 0, openrouter: 0 };
    this._lastServedProvider = null;
    this._ollamaProbe = { reachable: false, checked: false, models: [] };
  }

  async refreshOllamaStatus(timeoutMs = 500) {
    const probe = await probeOllama(this.config.providers.ollama.baseUrl, {
      timeoutMs,
      fetchImpl: this.fetchImpl,
    });
    this._ollamaProbe = { ...probe, checked: true };
    this.config.providers.ollama.reachable = probe.reachable;
    if (probe.reachable && probe.models.length > 0 && !probe.models.includes(this.config.providers.ollama.model)) {
      if (!process.env.OLLAMA_MODEL) {
        this.config.providers.ollama.model = probe.models[0];
      }
    }
    return this._ollamaProbe;
  }

  /**
   * Returns strict boolean detection & operational status ONLY.
   * Includes short sanitized HTTP error reason for tooltips — NEVER keys or prefixes.
   */
  getProviderSummary() {
    const active = this.resolveProvider('auto');
    const currentActive = this._lastServedProvider || active.provider;
    const ollamaDetected = this._ollamaProbe.checked
      ? this._ollamaProbe.reachable
      : false;

    const buildProviderInfo = (id, shortLabel, label, detected, model, priority) => {
      const cb = this.breaker.getInfo(`provider:${id}`);
      let status = 'missing';
      if (detected) {
        if (cb) status = 'degraded';
        else if (currentActive === id) status = 'active';
        else status = 'standby';
      }
      return {
        id,
        short_label: shortLabel,
        label,
        detected,
        configured: detected,
        status,
        model,
        priority,
        last_error: cb ? cb.reason : null,
        cooldown_sec: cb ? cb.remainingSec : 0,
      };
    };

    const providers = [
      buildProviderInfo(
        'groq',
        'Groq',
        'Groq (Free Tier — Fastest)',
        this.config.providers.groq.configured,
        this.config.providers.groq.model,
        1
      ),
      buildProviderInfo(
        'gemini',
        'Gemini',
        'Google Gemini (Free Tier)',
        this.config.providers.gemini.configured,
        this.config.providers.gemini.model,
        2
      ),
      buildProviderInfo(
        'openrouter',
        'OpenRouter',
        'OpenRouter (:free only)',
        this.config.providers.openrouter.configured,
        this.config.providers.openrouter.model,
        3
      ),
      buildProviderInfo(
        'ollama',
        'Ollama',
        'Local Ollama (Offline)',
        ollamaDetected,
        this.config.providers.ollama.model,
        4
      ),
      {
        id: 'simulator',
        short_label: 'Simulator',
        label: 'Local Dry-Run Simulator (No Key)',
        detected: true,
        configured: true,
        status: currentActive === 'simulator' ? 'active' : 'standby',
        model: 'local-sim-v1',
        priority: 5,
        last_error: null,
        cooldown_sec: 0,
      },
    ];

    return {
      active_provider: currentActive,
      active_model:
        providers.find((p) => p.id === currentActive)?.model || active.model,
      failover_order: AUTO_FAILOVER_ORDER,
      spend_usd: 0,
      detection: {
        gemini: this.config.providers.gemini.configured ? 'detected' : 'missing',
        groq: this.config.providers.groq.configured ? 'detected' : 'missing',
        openrouter: this.config.providers.openrouter.configured ? 'detected' : 'missing',
        ollama: ollamaDetected ? 'detected' : 'missing',
      },
      providers,
    };
  }

  /**
   * Resolve primary provider following fastest-healthy Auto order:
   * Groq -> Gemini -> OpenRouter (:free) -> Ollama
   */
  resolveProvider(requestedProvider = 'auto', requestedModel = '') {
    const req = (requestedProvider || 'auto').toLowerCase();

    if (req === 'simulator') {
      return { provider: 'simulator', model: requestedModel || 'local-sim-v1' };
    }
    if (req === 'groq') {
      return { provider: 'groq', model: requestedModel || this.config.providers.groq.model };
    }
    if (req === 'gemini') {
      return { provider: 'gemini', model: requestedModel || this.config.providers.gemini.model };
    }
    if (req === 'openrouter') {
      const model = requestedModel || this.config.providers.openrouter.model;
      assertFreeOpenRouterModel(model);
      return { provider: 'openrouter', model };
    }
    if (req === 'ollama') {
      return { provider: 'ollama', model: requestedModel || this.config.providers.ollama.model };
    }

    const chain = this.resolveFailoverChain('auto', requestedModel);
    return chain[0] || { provider: 'ollama', model: this.config.providers.ollama.model };
  }

  /**
   * Build the ordered provider chain for a request.
   * Providers with an open Circuit Breaker are SKIPPED IMMEDIATELY (0ms delay)
   * whenever at least one healthy provider is available.
   */
  resolveFailoverChain(requestedProvider = 'auto', requestedModel = '', { byokKeys = null } = {}) {
    const req = (requestedProvider || 'auto').toLowerCase();
    if (req !== 'auto') {
      return [this.resolveProvider(req, requestedModel)];
    }

    const hasKeyFor = (id) =>
      Boolean((byokKeys && byokKeys[id]) || this.config.providers[id]?.configured);

    const configured = [];
    for (const id of AUTO_FAILOVER_ORDER) {
      if (id === 'groq' && hasKeyFor('groq')) {
        configured.push({ provider: 'groq', model: this.config.providers.groq.model });
      } else if (id === 'gemini' && hasKeyFor('gemini')) {
        configured.push({ provider: 'gemini', model: this.config.providers.gemini.model });
      } else if (id === 'openrouter' && hasKeyFor('openrouter')) {
        configured.push({ provider: 'openrouter', model: this.config.providers.openrouter.model });
      } else if (id === 'ollama') {
        if (this._ollamaProbe.reachable || configured.length === 0) {
          configured.push({ provider: 'ollama', model: this.config.providers.ollama.model });
        }
      }
    }

    if (requestedModel && configured.length > 0) {
      configured[0] = { ...configured[0], model: requestedModel };
    }

    const healthy = configured.filter((p) => !this.breaker.isOpen(`provider:${p.provider}`));
    if (healthy.length > 0) {
      return healthy;
    }

    return configured;
  }

  _nextKey(provider, byokKeys = null) {
    // Strictly in-memory BYOK override — never persisted, never logged
    const byok = byokKeys && typeof byokKeys[provider] === 'string' ? byokKeys[provider].trim() : '';
    if (byok) return byok;

    const keys = this.config.providers[provider]?.keys || [];
    if (keys.length === 0) {
      const err = new Error(
        `No API key configured for ${provider.toUpperCase()}. Add it to .env or supply a BYOK key.`
      );
      err.retryable = false;
      throw err;
    }
    const idx = this._keyCursors[provider] % keys.length;
    this._keyCursors[provider] = (idx + 1) % keys.length;
    return keys[idx];
  }

  async _fetchWithTimeout(url, options = {}) {
    const timeoutMs = this.config.rateLimit.requestTimeoutMs || 20000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await this.fetchImpl(url, {
        ...options,
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        const timeoutErr = new Error(`Request timed out after ${timeoutMs}ms`);
        timeoutErr.name = 'TimeoutError';
        timeoutErr.retryable = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async generate({
    provider = 'auto',
    model = '',
    systemPrompt = '',
    userPrompt = '',
    temperature = 0,
    jsonMode = false,
    useCache = true,
    trySalt = '',
    purpose = 'eval',
    maxTokens = null,
    byokKeys = null,
    workspaceScope = '',
  }) {
    const effectiveMaxTokens =
      maxTokens ?? (purpose === 'optimizer' ? 1400 : this.config.rateLimit.maxTokens || 900);

    // Build all configured providers for cache lookup (scoped by workspaceScope when in Public Mode)
    const req = (provider || 'auto').toLowerCase();
    const cacheCandidates =
      req === 'auto'
        ? AUTO_FAILOVER_ORDER.filter(
            (id) =>
              (id === 'ollama' && this._ollamaProbe.reachable) ||
              (id !== 'ollama' && ((byokKeys && byokKeys[id]) || this.config.providers[id]?.configured))
          ).map((id) => ({ provider: id, model: this.config.providers[id].model }))
        : [this.resolveProvider(req, model)];

    if (useCache && this.db) {
      for (const candidate of cacheCandidates) {
        const cacheKey = buildCacheKey({
          provider: candidate.provider,
          model: candidate.model,
          systemPrompt,
          userPrompt,
          temperature,
          jsonMode,
          trySalt,
          workspaceScope,
        });
        const cached = this.db.getCache(cacheKey);
        if (cached) {
          return {
            text: cached.response_text,
            provider: candidate.provider,
            model: candidate.model,
            cached: true,
            latencyMs: 0,
            promptTokens: cached.prompt_tokens,
            completionTokens: cached.completion_tokens,
            cacheKey,
            failoverFrom: null,
          };
        }
      }
    }

    // Active healthy failover chain (skips circuit-broken providers in 0ms)
    const chain = this.resolveFailoverChain(provider, model, { byokKeys });
    const errors = [];
    const failedProviders = [];

    for (let i = 0; i < chain.length; i++) {
      const target = chain[i];
      const hasNext = i < chain.length - 1;

      try {
        const started = Date.now();
        const result = await this._executeProviderWithModelFallbacks(target, {
          systemPrompt,
          userPrompt,
          temperature,
          jsonMode,
          trySalt,
          purpose,
          maxTokens: effectiveMaxTokens,
          byokKeys,
        });

        const servedModel = result.model || target.model;
        const latencyMs = Date.now() - started;
        const promptTokens =
          result.promptTokens ?? estimateTokens(`${systemPrompt}\n${userPrompt}`);
        const completionTokens = result.completionTokens ?? estimateTokens(result.text);

        this.breaker.reset(`provider:${target.provider}`);
        this._lastServedProvider = target.provider;

        const cacheKey = buildCacheKey({
          provider: target.provider,
          model: servedModel,
          systemPrompt,
          userPrompt,
          temperature,
          jsonMode,
          trySalt,
          workspaceScope,
        });

        if (useCache && this.db) {
          this.db.setCache({
            cacheKey,
            provider: target.provider,
            model: servedModel,
            responseText: result.text,
            promptTokens,
            completionTokens,
          });
        }

        return {
          text: result.text,
          provider: target.provider,
          model: servedModel,
          cached: false,
          latencyMs,
          promptTokens,
          completionTokens,
          cacheKey,
          failoverFrom: failedProviders.length > 0 ? failedProviders.join(' -> ') : null,
        };
      } catch (err) {
        if (err?.code === 'PAID_MODEL_BLOCKED') {
          throw err;
        }
        const safeMsg = sanitizeSecrets(err?.message || 'Provider error');
        errors.push(`${target.provider}: ${safeMsg}`);
        failedProviders.push(target.provider);

        // Trip the provider Circuit Breaker so subsequent rows skip it in 0ms!
        this.breaker.trip(`provider:${target.provider}`, err);

        if (hasNext) {
          continue;
        }

        if (chain.length === 1) {
          err.message = safeMsg;
          throw err;
        }
        const combined = new Error(`All free providers failed (${errors.join(' | ')})`);
        combined.retryable = false;
        throw combined;
      }
    }
  }

  /**
   * Execute a single provider across its healthy fallback models, tripping individual
   * model circuit breakers on 404/429/503 so dead models are skipped in 0ms on future rows.
   */
  async _executeProviderWithModelFallbacks(target, params) {
    if (target.provider === 'simulator') {
      return this._callSimulator(params);
    }
    if (target.provider === 'ollama') {
      return this.queue.enqueue(() =>
        this._callOllama({ model: target.model, ...params })
      );
    }

    const defaultsMap = {
      gemini: DEFAULT_GEMINI_MODELS,
      groq: DEFAULT_GROQ_MODELS,
      openrouter: DEFAULT_OPENROUTER_FREE_MODELS,
    };

    const rawList = [
      target.model,
      ...(this.config.providers[target.provider]?.fallbackModels || defaultsMap[target.provider] || []),
    ].filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    if (target.provider === 'openrouter') {
      // Check requested primary model FIRST against the strict $0.00 guardrail!
      assertFreeOpenRouterModel(target.model);
    }

    const candidates = rawList.filter((m) =>
      target.provider === 'openrouter' ? isAllowedFreeOpenRouterModel(m) : true
    );

    const healthyModels = candidates.filter(
      (m) => !this.breaker.isOpen(`model:${target.provider}:${m}`)
    );
    const modelsToTry = healthyModels.length > 0 ? healthyModels : candidates.slice(0, 1);

    let lastErr = null;
    for (let i = 0; i < modelsToTry.length; i++) {
      const m = modelsToTry[i];
      const modelKey = `model:${target.provider}:${m}`;
      // Only spend retries on the last remaining model; otherwise fail fast to the next fallback model!
      const isLastModel = i === modelsToTry.length - 1;

      try {
        const res = await this.queue.enqueue(
          () => {
            if (target.provider === 'gemini') {
              return this._callGemini({ model: m, ...params });
            }
            if (target.provider === 'groq') {
              return this._callGroq({ model: m, ...params });
            }
            if (target.provider === 'openrouter') {
              return this._callOpenRouterSingle({ model: m, ...params });
            }
            throw new Error(`Unsupported provider: ${target.provider}`);
          },
          { maxRetries: isLastModel ? this.queue.maxRetries : 0 }
        );

        // Promote working fallback model to primary so future rows hit it first!
        this.config.providers[target.provider].model = res.model || m;
        this.breaker.reset(modelKey);
        return res;
      } catch (err) {
        if (err?.code === 'PAID_MODEL_BLOCKED') throw err;
        lastErr = err;
        const status = Number(err?.status || 0);

        // Auth errors (401/403) affect the whole provider — stop trying other models immediately
        if (status === 401 || status === 403) {
          throw err;
        }

        // Trip per-model breaker (10m for 404, 180s for 429/503/timeout) and move to next model
        this.breaker.trip(modelKey, err);
        if (!isLastModel) {
          continue;
        }
      }
    }

    throw lastErr || new Error(`${target.provider} failed across all models`);
  }

  async _callGemini({ model, systemPrompt, userPrompt, temperature, jsonMode, maxTokens, byokKeys }) {
    const apiKey = this._nextKey('gemini', byokKeys);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const body = {
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature,
        ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
        ...(jsonMode ? { responseMimeType: 'application/json' } : {}),
      },
    };
    if (systemPrompt) {
      body.systemInstruction = { parts: [{ text: systemPrompt }] };
    }

    const res = await this._fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await safeReadText(res);
      throw makeHttpError('Gemini', res.status, errText, res.headers);
    }

    const data = await res.json();
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.map((p) => p.text || '').join('').trim();
    const usage = data?.usageMetadata || {};

    return {
      text,
      model,
      promptTokens: usage.promptTokenCount,
      completionTokens: usage.candidatesTokenCount,
    };
  }

  async _callGroq({ model, systemPrompt, userPrompt, temperature, jsonMode, maxTokens, byokKeys }) {
    const apiKey = this._nextKey('groq', byokKeys);
    const url = 'https://api.groq.com/openai/v1/chat/completions';

    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userPrompt });

    const body = {
      model,
      messages,
      temperature,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    };

    const res = await this._fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await safeReadText(res);
      throw makeHttpError('Groq', res.status, errText, res.headers);
    }

    const data = await res.json();
    const text = (data?.choices?.[0]?.message?.content || '').trim();
    const usage = data?.usage || {};

    return {
      text,
      model,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
    };
  }

  async _callOpenRouterSingle({ model, systemPrompt, userPrompt, temperature, jsonMode, maxTokens, byokKeys }) {
    assertFreeOpenRouterModel(model);

    const apiKey = this._nextKey('openrouter', byokKeys);
    const url = 'https://openrouter.ai/api/v1/chat/completions';

    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userPrompt });

    const body = {
      model,
      messages,
      temperature,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
      ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    };

    const res = await this._fetchWithTimeout(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'http://127.0.0.1:3850',
        'X-Title': 'LocalPotter',
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await safeReadText(res);
      throw makeHttpError('OpenRouter', res.status, errText, res.headers);
    }

    const data = await res.json();
    const text = (data?.choices?.[0]?.message?.content || '').trim();
    const usage = data?.usage || {};

    return {
      text,
      model,
      promptTokens: usage.prompt_tokens,
      completionTokens: usage.completion_tokens,
    };
  }

  async _callOllama({ model, systemPrompt, userPrompt, temperature, jsonMode, maxTokens }) {
    const url = `${this.config.providers.ollama.baseUrl}/api/chat`;
    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: userPrompt });

    const body = {
      model,
      messages,
      stream: false,
      options: { temperature, ...(maxTokens ? { num_predict: maxTokens } : {}) },
      ...(jsonMode ? { format: 'json' } : {}),
    };

    let res;
    try {
      res = await this._fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      const wrapped = new Error(
        `Ollama unreachable at ${this.config.providers.ollama.baseUrl}. Start Ollama, add a free API key in .env, or select Local Dry-Run Simulator.`
      );
      wrapped.retryable = false;
      throw wrapped;
    }

    if (!res.ok) {
      const errText = await safeReadText(res);
      throw makeHttpError('Ollama', res.status, errText, res.headers);
    }

    const data = await res.json();
    const text = (data?.message?.content || '').trim();

    return {
      text,
      model,
      promptTokens: data?.prompt_eval_count,
      completionTokens: data?.eval_count,
    };
  }

  async _callSimulator({ systemPrompt, userPrompt, trySalt, purpose }) {
    if (purpose === 'rubric_setup') {
      return {
        text: JSON.stringify({
          criteria: [
            'Directly addresses the core user question with concrete specifics',
            'Cites actionable next steps or concrete recommendations',
            'Maintains clear, concise structure without unnecessary filler',
            'Avoids fabricating facts, metrics, or unsupported claims',
          ],
          cases: [
            { id: 'case-01', input: 'Audit a checkout handler that silently swallows payment gateway timeouts.' },
            { id: 'case-02', input: 'Summarize key security risks of storing JWT tokens in localStorage.' },
            { id: 'case-03', input: 'Review a SQL query joining three unindexed tables on 5M rows.' },
            { id: 'case-04', input: 'Critique a vague product launch email that lacks a call to action.' },
            { id: 'case-05', input: 'Analyze an API endpoint missing rate limiting and input validation.' },
            { id: 'case-06', input: 'Edge case: empty or contradictory user input asking for an impossible guarantee.' },
          ],
        }),
        model: 'local-sim-v1',
      };
    }

    if (purpose === 'judge') {
      const critBlockMatch = userPrompt.match(/=== BINARY RUBRIC CRITERIA[^\n]*===\n([\s\S]*?)\n\nReturn strict raw JSON/);
      const critLines = (critBlockMatch?.[1] || '')
        .split('\n')
        .map((l) => l.replace(/^\d+\.\s*/, '').trim())
        .filter(Boolean);
      const outMatch = userPrompt.match(/=== MODEL OUTPUT TO EVALUATE ===\n([\s\S]*?)\n\n===/);
      const outputText = (outMatch?.[1] || '').toLowerCase();
      const results = critLines.map((criterion, idx) => {
        const hasAction = outputText.includes('action') || outputText.includes('fix') || outputText.includes('step') || outputText.includes('recommend');
        const hasEvidence = outputText.includes('risk') || outputText.includes('evidence') || outputText.includes('issue') || outputText.includes('specific');
        const pass = (idx % 2 === 0 ? hasEvidence : hasAction) || outputText.includes('checklist');
        return {
          criterion,
          reason: pass
            ? `Output contains concrete evidence satisfying "${criterion.slice(0, 48)}".`
            : `Output lacks explicit evidence for "${criterion.slice(0, 48)}".`,
          pass,
        };
      });
      return {
        text: JSON.stringify({ results }),
        model: 'local-sim-v1',
      };
    }

    if (purpose === 'optimizer') {
      if (userPrompt.includes('SURGICAL ANTI-BLOAT')) {
        const roundMatch = userPrompt.match(/Round\s+(\d+)/i);
        const roundNum = roundMatch ? Number(roundMatch[1]) : 1;
        return {
          text: JSON.stringify({
            notes: `Simulated rubric diagnosis (Round ${roundNum}): added explicit evidence and actionable fix requirements concisely.`,
            candidates: [
              {
                rationale: 'Surgical edit: mandate concrete issue/risk evidence and numbered actionable fix steps concisely.',
                prompt: 'Provide a concise, evidence-based response: (1) identify the specific risk/issue from the input, (2) give concrete actionable fix steps, (3) avoid filler or fabricated facts.',
              },
              {
                rationale: 'Surgical edit: add a tight 3-bullet checklist covering evidence, concrete action, and edge-case handling.',
                prompt: 'Respond concisely using a 3-point checklist: Specific Issue/Risk identified from input, Actionable Fix Steps recommended, and Edge-Case / Evidence Check (no fabricated claims).',
              },
            ],
          }),
          model: 'local-sim-v1',
        };
      }
      const roundMatch = userPrompt.match(/Round\s+(\d+)/i);
      const roundNum = roundMatch ? Number(roundMatch[1]) : 1;
      const candidates = [
        {
          rationale: `Round ${roundNum} — Enforce strict raw JSON without markdown fences and explicit allowed enum values.`,
          prompt:
            'Extract the complaint into a SINGLE strict JSON object (no markdown fences, no prose). Required keys: category (one of: billing, security, bug, account, performance, feature_request), severity (one of: critical, high, medium, low), requires_escalation (boolean: true for critical/security/outage/chargeback, else false), referenced_urls (array of exact verbatim URLs from the input only — never invent URLs).',
        },
        {
          rationale: `Round ${roundNum} — Add deterministic rubric for severity calibration, escalation triggers, and zero-hallucination URL copying.`,
          prompt:
            'You are a strict JSON triage extractor. Return ONLY valid raw JSON matching exact keys: {"category","severity","requires_escalation","referenced_urls"}.\nRules:\n1. category ∈ [billing, security, bug, account, performance, feature_request]\n2. severity ∈ [critical, high, medium, low] (data leak/CVE/outage/production crash=critical; double-charge/login lock/major crash=high; slowness/minor bug=medium; enhancement=low)\n3. requires_escalation = true iff severity is critical OR category is security OR billing duplicate charge OR account lockout.\n4. referenced_urls = ONLY URLs copied verbatim from the user complaint text; [] if none.',
        },
        {
          rationale: `Round ${roundNum} — Compact constraint checklist focusing on schema strictness and exact verbatim URL extraction.`,
          prompt:
            'Output raw JSON only (no backticks). Schema: {category: billing|security|bug|account|performance|feature_request, severity: critical|high|medium|low, requires_escalation: boolean, referenced_urls: string[]}. Never fabricate URLs — copy verbatim URLs from input only. Escalate critical issues, security vulnerabilities, lockouts, and billing overcharges.',
        },
      ];
      return {
        text: JSON.stringify({
          notes: `Simulated diagnosis for Round ${roundNum}: tightened JSON syntax, enum constraints, severity/escalation rubric, and verbatim URL rule.`,
          candidates,
        }),
        model: 'local-sim-v1',
      };
    }

    if (purpose === 'eval_open_text') {
      const pLow = systemPrompt.toLowerCase();
      const parts = [`Summary for: ${userPrompt.slice(0, 80)}.`];
      if (pLow.includes('risk') || pLow.includes('issue') || pLow.includes('evidence') || pLow.includes('specific')) {
        parts.push('Specific issue/risk identified directly from the input evidence.');
      }
      if (pLow.includes('action') || pLow.includes('fix') || pLow.includes('step') || pLow.includes('recommend')) {
        parts.push('Actionable fix steps: validate input, add explicit error handling, and verify with tests.');
      }
      if (pLow.includes('checklist')) {
        parts.push('Checklist complete: evidence verified, no fabricated claims.');
      }
      return { text: parts.join(' '), model: 'local-sim-v1' };
    }

    const promptLower = systemPrompt.toLowerCase();
    const enforcesRawJson =
      promptLower.includes('no markdown') ||
      promptLower.includes('raw json') ||
      promptLower.includes('no backticks') ||
      promptLower.includes('strict json');
    const enforcesEnums =
      promptLower.includes('billing') &&
      promptLower.includes('security') &&
      promptLower.includes('feature_request');
    const enforcesNoHallucinatedUrls =
      promptLower.includes('verbatim') ||
      promptLower.includes('never invent') ||
      promptLower.includes('never fabricate') ||
      promptLower.includes('from the input only');
    const enforcesRubric =
      promptLower.includes('escalat') &&
      (promptLower.includes('critical') || promptLower.includes('rubric') || promptLower.includes('iff'));

    const text = userPrompt;
    const lower = text.toLowerCase();
    const urls = [...text.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)].map((m) =>
      m[0].replace(/[.,;:!?]+$/, '')
    );

    let category = 'bug';
    if (lower.includes('cve') || lower.includes('xss') || lower.includes('token') || lower.includes('leak') || lower.includes('security') || lower.includes('unauthorized')) {
      category = 'security';
    } else if (lower.includes('charged') || lower.includes('invoice') || lower.includes('billing') || lower.includes('refund') || lower.includes('subscription')) {
      category = 'billing';
    } else if (lower.includes('locked out') || lower.includes('2fa') || lower.includes('sso') || lower.includes('password reset') || lower.includes('cannot log in')) {
      category = 'account';
    } else if (lower.includes('slow') || lower.includes('latency') || lower.includes('timeout') || lower.includes('cpu') || lower.includes('memory')) {
      category = 'performance';
    } else if (lower.includes('feature') || lower.includes('would love') || lower.includes('dark mode') || lower.includes('export to csv') || lower.includes('please add')) {
      category = 'feature_request';
    }

    let severity = 'medium';
    if (category === 'security' || lower.includes('production down') || lower.includes('all users') || lower.includes('data loss') || lower.includes('outage')) {
      severity = 'critical';
    } else if (lower.includes('charged twice') || lower.includes('double-charged') || lower.includes('locked out') || lower.includes('crashes immediately') || lower.includes('cannot log in')) {
      severity = 'high';
    } else if (category === 'feature_request') {
      severity = 'low';
    }

    const requiresEscalation =
      severity === 'critical' ||
      category === 'security' ||
      (category === 'billing' && (lower.includes('twice') || lower.includes('double'))) ||
      (category === 'account' && (lower.includes('locked') || lower.includes('cannot log in')));

    const out = {
      category: enforcesEnums ? category : category === 'feature_request' ? 'feature' : category,
      severity: enforcesRubric ? severity : severity === 'high' ? 'medium' : severity,
      requires_escalation: enforcesRubric ? requiresEscalation : severity === 'critical',
      referenced_urls: enforcesNoHallucinatedUrls
        ? urls
        : urls.length > 0
          ? urls
          : ['https://help.example.com/support'],
    };

    const hash = crypto.createHash('md5').update(`${userPrompt}|${trySalt}`).digest()[0];
    if (!enforcesRawJson && hash % 2 === 0) {
      return {
        text: '```json\n' + JSON.stringify(out, null, 2) + '\n```',
        model: 'local-sim-v1',
      };
    }

    return { text: JSON.stringify(out), model: 'local-sim-v1' };
  }
}

async function safeReadText(res) {
  try {
    return (await res.text()).slice(0, 600);
  } catch {
    return '';
  }
}

function makeHttpError(providerName, status, bodyText, headers) {
  const sanitized = sanitizeSecrets(bodyText || '');
  const err = new Error(`${providerName} HTTP ${status}: ${sanitized || 'Request failed'}`);
  err.status = status;
  err.retryable = status === 429 || status >= 500;
  const retryAfter = headers?.get?.('retry-after');
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (!Number.isNaN(secs) && secs > 0) {
      err.retryAfterMs = Math.min(secs * 1000, 1500);
    }
  }
  return err;
}
