import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getRuntimeConfig, loadEnv, PROJECT_ROOT } from './env.mjs';
import { LocalPotterDB } from './db.mjs';
import { LLMEngine } from './llm.mjs';
import {
  parseDataset,
  PromptOptimizer,
  resolveTargetLanguage,
  summarizeEvaluations,
} from './optimizer.mjs';

loadEnv();

const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const SAMPLE_PATH = path.join(PROJECT_ROOT, 'examples', 'sample_complaints.json');

export const INPUT_CAPS = {
  maxBodyBytes: 256 * 1024, // 256 KB
  maxRecords: 50,
  maxRounds: 5,
  maxCandidatesPerRound: 5,
  maxTriesPerRecord: 3,
  maxPromptLength: 12000,
  maxRubricCriteria: 10,
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const COOKIE_NAME = 'lp_ws';

function loadOrCreateWorkspaceSecret(dbPath, env) {
  if (env.WORKSPACE_SECRET && String(env.WORKSPACE_SECRET).trim().length >= 16) {
    return String(env.WORKSPACE_SECRET).trim();
  }
  if (!dbPath || dbPath === ':memory:') {
    return crypto.randomBytes(32).toString('hex');
  }
  const secretPath = path.join(path.dirname(dbPath), '.workspace_secret');
  try {
    if (fs.existsSync(secretPath)) {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    fs.mkdirSync(path.dirname(secretPath), { recursive: true });
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretPath, generated, { encoding: 'utf8', mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}

export function signWorkspaceId(workspaceId, secret) {
  const sig = crypto.createHmac('sha256', secret).update(workspaceId).digest('hex');
  return `${workspaceId}.${sig}`;
}

export function verifyWorkspaceToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const wsId = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^(local|ws_[a-f0-9-]{8,64})$/i.test(wsId)) return null;
  const expected = crypto.createHmac('sha256', secret).update(wsId).digest('hex');
  try {
    const a = Buffer.from(sig, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length || a.length === 0) return null;
    return crypto.timingSafeEqual(a, b) ? wsId : null;
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractByokHeaders(req) {
  const h = req.headers || {};
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const keys = {
    groq: clean(h['x-byok-groq']),
    gemini: clean(h['x-byok-gemini']),
    openrouter: clean(h['x-byok-openrouter']),
  };
  const active = Boolean(keys.groq || keys.gemini || keys.openrouter);
  return { keys: active ? keys : null, active };
}

export function getClientIp(req, publicMode = false) {
  if (publicMode) {
    const fwd = req.headers?.['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      return fwd.split(',')[0].trim();
    }
  }
  return req.socket?.remoteAddress || '127.0.0.1';
}

function isHttpsRequest(req) {
  const proto = req.headers?.['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return Boolean(req.socket?.encrypted);
}

class DailyQuotaTracker {
  constructor(env = process.env) {
    this.limits = {
      runsPerWs: Math.max(1, Number(env.FREE_DAILY_RUNS_PER_WS ?? 5)),
      setupsPerWs: Math.max(1, Number(env.FREE_DAILY_SETUPS_PER_WS ?? 10)),
      runsPerIp: Math.max(1, Number(env.FREE_DAILY_RUNS_PER_IP ?? 15)),
    };
    this._counts = new Map();
  }

  _today() {
    return new Date().toISOString().slice(0, 10);
  }

  _get(key) {
    return this._counts.get(key) || 0;
  }

  _inc(key) {
    const next = this._get(key) + 1;
    this._counts.set(key, next);
    return next;
  }

  checkAndConsume(action, { workspaceId, ip }) {
    const day = this._today();
    if (action === 'run') {
      const wsKey = `${day}:run:ws:${workspaceId}`;
      const ipKey = `${day}:run:ip:${ip}`;
      const wsUsed = this._get(wsKey);
      if (wsUsed >= this.limits.runsPerWs) {
        return {
          allowed: false,
          scope: 'workspace',
          limit: this.limits.runsPerWs,
          used: wsUsed,
        };
      }
      const ipUsed = this._get(ipKey);
      if (ipUsed >= this.limits.runsPerIp) {
        return {
          allowed: false,
          scope: 'ip',
          limit: this.limits.runsPerIp,
          used: ipUsed,
        };
      }
      this._inc(wsKey);
      this._inc(ipKey);
      return { allowed: true };
    }

    if (action === 'setup') {
      const wsKey = `${day}:setup:ws:${workspaceId}`;
      const wsUsed = this._get(wsKey);
      if (wsUsed >= this.limits.setupsPerWs) {
        return {
          allowed: false,
          scope: 'workspace',
          limit: this.limits.setupsPerWs,
          used: wsUsed,
        };
      }
      this._inc(wsKey);
      return { allowed: true };
    }

    return { allowed: true };
  }
}

export function createAppServer({ dbPath, env = process.env } = {}) {
  const config = getRuntimeConfig(env);
  const resolvedDbPath = dbPath || config.dbPath;
  if (resolvedDbPath && resolvedDbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(resolvedDbPath), { recursive: true });
  }
  const db = new LocalPotterDB(resolvedDbPath);
  db.resetStaleRunningStates();

  const publicMode = String(env.PUBLIC_MODE || '') === '1';
  const workspaceSecret = loadOrCreateWorkspaceSecret(resolvedDbPath, env);
  const quotas = new DailyQuotaTracker(env);
  const sseClients = new Set(); // { res, workspaceId }

  const broadcast = (event) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    const camp = event?.campaignId ? db.getCampaign(event.campaignId) : null;
    const eventWs = camp?.workspace_id || null;
    for (const client of sseClients) {
      if (publicMode && eventWs && client.workspaceId !== eventWs) continue;
      try {
        client.res.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const llm = new LLMEngine({ db, env });
  const optimizer = new PromptOptimizer({ db, llm, onEvent: broadcast });
  let lastOllamaProbeAt = 0;

  const ensureOllamaProbed = async () => {
    const now = Date.now();
    if (now - lastOllamaProbeAt > 5000) {
      lastOllamaProbeAt = now;
      await llm.refreshOllamaStatus(500);
    }
  };

  const resolveRequestWorkspace = (req, res) => {
    const cookies = parseCookies(req.headers?.cookie);
    const verified = verifyWorkspaceToken(cookies[COOKIE_NAME], workspaceSecret);
    const secureFlag = isHttpsRequest(req) ? '; Secure' : '';

    if (!publicMode) {
      // Local Mode: default to 'local' so all existing local campaigns remain visible
      const wsId = verified || 'local';
      if (!verified) {
        const signed = signWorkspaceId(wsId, workspaceSecret);
        res.setHeader(
          'Set-Cookie',
          `${COOKIE_NAME}=${encodeURIComponent(signed)}; Path=/; HttpOnly; SameSite=Lax${secureFlag}`
        );
      }
      return wsId;
    }

    // Public Mode: every new visitor receives an isolated ws_<uuid> workspace
    if (verified && verified !== 'local') {
      return verified;
    }
    const freshWs = `ws_${crypto.randomUUID()}`;
    const signed = signWorkspaceId(freshWs, workspaceSecret);
    res.setHeader(
      'Set-Cookie',
      `${COOKIE_NAME}=${encodeURIComponent(signed)}; Path=/; HttpOnly; SameSite=Lax${secureFlag}`
    );
    return freshWs;
  };

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
      res.setHeader(k, v);
    }

    try {
      req.workspaceId = resolveRequestWorkspace(req, res);
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      // SSE live updates stream (workspace-scoped in Public Mode)
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);
        const client = { res, workspaceId: req.workspaceId };
        sseClients.add(client);
        req.on('close', () => sseClients.delete(client));
        return;
      }

      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, url, {
          db,
          llm,
          optimizer,
          ensureOllamaProbed,
          publicMode,
          quotas,
        });
        return;
      }

      serveStatic(res, pathname);
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(res, status, { error: err.message || 'Internal Server Error' });
    }
  });

  return { server, db, llm, optimizer, config, ensureOllamaProbed, publicMode };
}

async function handleApi(
  req,
  res,
  url,
  { db, llm, optimizer, ensureOllamaProbed, publicMode, quotas }
) {
  const pathname = url.pathname;
  const method = req.method || 'GET';
  const wsScope = publicMode ? req.workspaceId : null; // null in local mode allows legacy 'local' seamlessly
  const cacheScope = publicMode ? req.workspaceId : '';
  const byok = extractByokHeaders(req);

  // GET /api/health
  if (method === 'GET' && pathname === '/api/health') {
    await ensureOllamaProbed();
    const summary = llm.getProviderSummary();
    return sendJson(res, 200, {
      ok: true,
      mode: publicMode ? 'public' : 'local',
      providers: summary.detection,
      app: 'LocalPotter',
      version: '4.0.0',
      public_mode: publicMode,
      byok_active: byok.active,
      quotas: publicMode ? quotas.limits : null,
      llm: summary,
      cache: db.getGlobalCacheStats(),
    });
  }

  // GET /api/sample-dataset
  if (method === 'GET' && pathname === '/api/sample-dataset') {
    if (!fs.existsSync(SAMPLE_PATH)) {
      return sendJson(res, 404, { error: 'Sample dataset not found.' });
    }
    const raw = fs.readFileSync(SAMPLE_PATH, 'utf8');
    const records = JSON.parse(raw);
    return sendJson(res, 200, {
      name: 'Software Complaint JSON Triage',
      description:
        'Extract strict JSON fields (category, severity, requires_escalation, referenced_urls) from 12 realistic user complaints without hallucinating URLs.',
      origin_prompt:
        'Read the software user complaint and return JSON with category, severity, requires_escalation, and referenced_urls.',
      records,
    });
  }

  // GET /api/campaigns
  if (method === 'GET' && pathname === '/api/campaigns') {
    return sendJson(res, 200, {
      campaigns: db.listCampaigns(wsScope),
      cache: db.getGlobalCacheStats(),
    });
  }

  // POST /api/generate-rubric-setup
  if (method === 'POST' && pathname === '/api/generate-rubric-setup') {
    const body = await readJsonBody(req);
    const originPrompt = String(body.originPrompt ?? body.origin_prompt ?? '').trim();
    const campaignGoal = String(body.campaignGoal ?? body.campaign_goal ?? '').trim();
    const count = Math.max(2, Math.min(12, Number(body.count ?? 6) || 6));
    const requestedProvider = String(body.provider || 'auto');
    const requestedLanguage = String(body.targetLanguage ?? body.target_language ?? 'auto');
    const resolvedLang = resolveTargetLanguage(requestedLanguage, campaignGoal, originPrompt);

    if (!campaignGoal && !originPrompt) {
      return sendJson(res, 400, {
        error: 'Provide campaignGoal (and optionally originPrompt) to generate rubric & test cases.',
      });
    }
    if (originPrompt.length > INPUT_CAPS.maxPromptLength || campaignGoal.length > INPUT_CAPS.maxPromptLength) {
      return sendJson(res, 400, {
        error: `Prompt/goal exceeds maximum length of ${INPUT_CAPS.maxPromptLength} characters.`,
      });
    }

    // Free-tier quota check in Public Mode when no BYOK key supplied
    if (publicMode && !byok.active && requestedProvider !== 'simulator') {
      const q = quotas.checkAndConsume('setup', {
        workspaceId: req.workspaceId,
        ip: getClientIp(req, publicMode),
      });
      if (!q.allowed) {
        return sendJson(res, 429, {
          error: `Daily free-pool Smart Setup limit reached (${q.used}/${q.limit}). Add your own free API key via API Keys (BYOK) for unlimited usage.`,
          code: 'FREE_QUOTA_EXCEEDED',
          scope: q.scope,
          limit: q.limit,
          used: q.used,
        });
      }
    }

    const langDirective =
      resolvedLang === 'ar'
        ? 'STRICT LANGUAGE LOCK (ARABIC / العربية): Write ALL rubric criteria AND ALL test case inputs strictly in natural Arabic (العربية). Keep JSON keys ("criteria", "cases", "id", "input") in English.'
        : resolvedLang === 'fr'
          ? 'STRICT LANGUAGE LOCK (FRENCH / FRANÇAIS): Write ALL rubric criteria AND ALL test case inputs strictly in natural French (Français). Keep JSON keys ("criteria", "cases", "id", "input") in English.'
          : 'STRICT LANGUAGE LOCK (ENGLISH): Write ALL rubric criteria AND ALL test case inputs strictly in English.';

    const systemPrompt = [
      'You are an expert prompt evaluation designer.',
      langDirective,
      'Given a campaign goal and optional starting prompt, generate:',
      '1) 3 to 5 concise, non-overlapping binary Pass/Fail rubric criteria derived from the goal (objective checks, never vague). For audit/defect-detection goals, phrase criteria so valid clean/negative-control inputs can pass without fabricating false defects (e.g., "If a defect exists, quotes it and suggests a fix; if clean, accurately confirms no defect").',
      `2) Exactly ${count} realistic, diverse plain-text test cases covering standard scenarios AND edge cases (including at least 1 clean/negative-control case when auditing/detecting defects).`,
      'Return strict raw JSON ONLY with NO markdown fences:',
      '{"criteria":["..."],"cases":[{"id":"case-01","input":"..."}]}',
    ].join('\n');

    const userPrompt = [
      `TARGET LANGUAGE: ${resolvedLang}`,
      `CAMPAIGN GOAL:\n${campaignGoal || '(derived from origin prompt)'}`,
      originPrompt ? `\nORIGIN PROMPT:\n${originPrompt}` : '',
      `\nGenerate 3-5 binary criteria and exactly ${count} diverse plain-text test cases (ids case-01..case-${String(count).padStart(2, '0')}) strictly in ${resolvedLang.toUpperCase()}.`,
    ].join('\n');

    const llmRes = await llm.generate({
      provider: requestedProvider,
      systemPrompt,
      userPrompt,
      temperature: 0.3,
      jsonMode: true,
      useCache: true,
      trySalt: `setup-${count}-${resolvedLang}`,
      purpose: 'rubric_setup',
      maxTokens: 1200,
      byokKeys: byok.keys,
      workspaceScope: cacheScope,
    });

    const parsed = parseRubricSetupResponse(llmRes.text, count, campaignGoal || originPrompt);
    return sendJson(res, 200, {
      criteria: parsed.criteria,
      cases: parsed.cases,
      targetLanguage: resolvedLang,
      provider: llmRes.provider,
      model: llmRes.model,
      cached: Boolean(llmRes.cached),
    });
  }

  // POST /api/campaigns
  if (method === 'POST' && pathname === '/api/campaigns') {
    const body = await readJsonBody(req);
    const originPrompt = String(body.origin_prompt || '').trim();
    if (!originPrompt) {
      return sendJson(res, 400, { error: 'origin_prompt is required.' });
    }
    if (originPrompt.length > INPUT_CAPS.maxPromptLength) {
      return sendJson(res, 400, {
        error: `origin_prompt exceeds max length of ${INPUT_CAPS.maxPromptLength} characters.`,
      });
    }
    if (!body.dataset) {
      return sendJson(res, 400, { error: 'dataset (JSON array or CSV string) is required.' });
    }

    const evalMode =
      (body.eval_mode || body.evalMode) === 'rubric_judge' ? 'rubric_judge' : 'structured_json';
    const rawCriteria = body.rubric_criteria ?? body.rubricCriteria ?? [];
    const rubricCriteria = Array.isArray(rawCriteria)
      ? rawCriteria.map((s) => String(s).trim()).filter(Boolean)
      : String(rawCriteria)
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);

    if (rubricCriteria.length > INPUT_CAPS.maxRubricCriteria) {
      return sendJson(res, 400, {
        error: `Too many rubric criteria (max ${INPUT_CAPS.maxRubricCriteria}).`,
      });
    }

    const targetRounds = Number(body.target_rounds ?? 3);
    const candidatesPerRound = Number(body.candidates_per_round ?? 2);
    const triesPerRecord = Number(body.tries_per_record ?? 1);

    if (!Number.isFinite(targetRounds) || targetRounds < 1 || targetRounds > INPUT_CAPS.maxRounds) {
      return sendJson(res, 400, {
        error: `target_rounds must be between 1 and ${INPUT_CAPS.maxRounds}.`,
      });
    }
    if (
      !Number.isFinite(candidatesPerRound) ||
      candidatesPerRound < 1 ||
      candidatesPerRound > INPUT_CAPS.maxCandidatesPerRound
    ) {
      return sendJson(res, 400, {
        error: `candidates_per_round must be between 1 and ${INPUT_CAPS.maxCandidatesPerRound}.`,
      });
    }
    if (
      !Number.isFinite(triesPerRecord) ||
      triesPerRecord < 1 ||
      triesPerRecord > INPUT_CAPS.maxTriesPerRecord
    ) {
      return sendJson(res, 400, {
        error: `tries_per_record must be between 1 and ${INPUT_CAPS.maxTriesPerRecord}.`,
      });
    }

    // Validate dataset record count cap before creating campaign
    let parsedRows;
    try {
      parsedRows = parseDataset(body.dataset, body.dataset_format || 'auto', { evalMode });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
    if (parsedRows.length > INPUT_CAPS.maxRecords) {
      return sendJson(res, 400, {
        error: `Dataset exceeds maximum of ${INPUT_CAPS.maxRecords} records (received ${parsedRows.length}).`,
      });
    }

    const campaign = optimizer.createCampaignFromDataset({
      name: body.name || 'Untitled Campaign',
      description: body.description || '',
      originPrompt,
      dataset: parsedRows,
      datasetFormat: 'auto',
      evalConfig: body.eval_config || null,
      evalMode,
      campaignGoal: body.campaign_goal ?? body.campaignGoal ?? '',
      rubricCriteria,
      targetLanguage: body.target_language ?? body.targetLanguage ?? 'auto',
      normalizeText: (body.normalize_text ?? body.normalizeText) !== false,
      workspaceId: req.workspaceId,
      provider: body.provider || 'auto',
      model: body.model || '',
      targetRounds,
      candidatesPerRound,
      triesPerRecord,
      splitSeed: body.split_seed ?? 42,
    });

    return sendJson(res, 201, { campaign: db.getCampaignDetail(campaign.id, wsScope) });
  }

  // GET /api/compare?ids=1,2
  if (method === 'GET' && pathname === '/api/compare') {
    const idsParam = url.searchParams.get('ids') || '';
    const ids = idsParam
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);

    const list =
      ids.length > 0
        ? ids.map((id) => db.getCampaignDetail(id, wsScope)).filter(Boolean)
        : db.listCampaigns(wsScope).slice(0, 6).map((c) => db.getCampaignDetail(c.id, wsScope));

    return sendJson(res, 200, { campaigns: list });
  }

  // Campaign-scoped routes: /api/campaigns/:id/...
  const campaignMatch = pathname.match(/^\/api\/campaigns\/(\d+)(?:\/([a-z-]+))?$/);
  if (campaignMatch) {
    const campaignId = Number(campaignMatch[1]);
    const sub = campaignMatch[2] || '';

    // Strict ownership enforcement (returns 404 if campaign does not belong to req.workspaceId)
    const owned = db.getCampaign(campaignId, wsScope);
    if (!owned) {
      return sendJson(res, 404, { error: 'Campaign not found.' });
    }

    if (method === 'GET' && !sub) {
      const detail = db.getCampaignDetail(campaignId, wsScope);
      return sendJson(res, 200, {
        campaign: detail,
        running: optimizer.isRunning(campaignId),
        progress: optimizer.getProgress(campaignId),
      });
    }

    if (method === 'DELETE' && !sub) {
      optimizer.stop(campaignId);
      db.deleteCampaign(campaignId, wsScope);
      return sendJson(res, 200, { deleted: true });
    }

    if (method === 'PATCH' && sub === 'rubric') {
      if (owned.eval_mode !== 'rubric_judge') {
        return sendJson(res, 400, {
          error: 'Rubric calibration is only available for Open-Text Rubric campaigns.',
        });
      }
      if (owned.rubric_locked) {
        return sendJson(res, 409, {
          error: 'Rubric is locked once Round 1+ has started and cannot be modified.',
        });
      }
      if (optimizer.isRunning(campaignId)) {
        return sendJson(res, 409, { error: 'Cannot modify rubric while campaign is running.' });
      }

      const body = await readJsonBody(req);
      const raw = body.rubricCriteria ?? body.rubric_criteria;
      const list = Array.isArray(raw)
        ? raw.map((c) => String(c).trim()).filter(Boolean)
        : typeof raw === 'string'
          ? raw
              .split(/\r?\n/)
              .map((c) => c.trim())
              .filter(Boolean)
          : [];

      if (list.length === 0) {
        return sendJson(res, 400, {
          error: 'rubricCriteria must contain at least one non-empty binary criterion.',
        });
      }
      if (list.length > INPUT_CAPS.maxRubricCriteria) {
        return sendJson(res, 400, {
          error: `Too many rubric criteria (max ${INPUT_CAPS.maxRubricCriteria}).`,
        });
      }

      const updated = db.updateCampaignRubric(campaignId, list, { resetRoundZero: true });
      return sendJson(res, 200, { campaign: updated });
    }

    if (method === 'GET' && sub === 'records') {
      const campaign = db.getCampaignDetail(campaignId, wsScope);
      const candParam = url.searchParams.get('candidate_id');
      const splitParam = url.searchParams.get('split') || 'all';
      const statusParam = url.searchParams.get('status') || 'all';

      const targetCandidateId = candParam
        ? Number(candParam)
        : campaign.leader?.id || campaign.origin?.id || null;

      if (!targetCandidateId) {
        const rawRows = db.getDatasetRows(
          campaignId,
          splitParam === 'train' || splitParam === 'holdout' ? splitParam : null
        );
        return sendJson(res, 200, {
          candidate: null,
          eval_mode: campaign.eval_mode,
          records: rawRows.map((r) => ({
            row_id: r.id,
            record_id: r.record_id,
            split: r.split,
            input: r.input,
            expected: r.expected,
            hitStatus: 'pending',
            passRate: null,
            tries: [],
            failureReasons: [],
            diff: [],
          })),
        });
      }

      const evals = db.getEvaluationsForCandidate(
        targetCandidateId,
        splitParam === 'train' || splitParam === 'holdout' ? splitParam : null
      );
      const targetCand = db.getCandidate(targetCandidateId);
      const originModel = campaign.origin_model || '';
      const summary = summarizeEvaluations(evals, { evalMode: campaign.eval_mode });
      let records = summary.recordSummaries.map((rec) => {
        const try0 = rec.tries?.[0];
        const prov = try0?.served_provider || '';
        const mod = try0?.served_model || '';
        const recModel = prov && mod ? `${prov}:${mod}` : (mod || prov);
        const shifted = Boolean(
          targetCand && !targetCand.is_origin && originModel && recModel && recModel !== originModel
        );
        return {
          ...rec,
          model_shift: {
            shifted,
            originModel,
            candidateModel: recModel,
          },
        };
      });
      if (statusParam !== 'all') {
        records = records.filter((r) => r.hitStatus === statusParam);
      }

      return sendJson(res, 200, {
        candidate: targetCand,
        eval_mode: campaign.eval_mode,
        origin_model: originModel,
        summary: {
          accuracyPct: summary.accuracyPct,
          meanScorePct: summary.meanScorePct,
          allPassedPct: summary.allPassedPct,
          alwaysHit: summary.alwaysHit,
          partlyHit: summary.partlyHit,
          neverHit: summary.neverHit,
        },
        records,
      });
    }

    if (method === 'POST' && (sub === 'run' || sub === 'step')) {
      const body = await readJsonBody(req);
      const mode = sub === 'step' || body.mode === 'step' ? 'step' : 'all';
      const asyncRun = body.async !== false;

      if (optimizer.isRunning(campaignId)) {
        return sendJson(res, 409, { error: 'Campaign is already running.' });
      }

      // Free-tier quota enforcement in Public Mode when no BYOK key is supplied
      if (publicMode && !byok.active && owned.provider !== 'simulator') {
        const q = quotas.checkAndConsume('run', {
          workspaceId: req.workspaceId,
          ip: getClientIp(req, publicMode),
        });
        if (!q.allowed) {
          return sendJson(res, 429, {
            error: `Daily free-pool run limit reached (${q.used}/${q.limit} per ${q.scope}). Add your own free Groq/Gemini/OpenRouter key via API Keys (BYOK) for unlimited runs.`,
            code: 'FREE_QUOTA_EXCEEDED',
            scope: q.scope,
            limit: q.limit,
            used: q.used,
          });
        }
      }

      if (asyncRun) {
        optimizer
          .run(campaignId, { mode, byokKeys: byok.keys, workspaceScope: cacheScope })
          .catch(() => {});
        return sendJson(res, 202, { started: true, mode, campaign_id: campaignId });
      }

      const detail = await optimizer.run(campaignId, {
        mode,
        byokKeys: byok.keys,
        workspaceScope: cacheScope,
      });
      return sendJson(res, 200, { campaign: detail });
    }

    if (method === 'POST' && sub === 'stop') {
      const stopped = optimizer.stop(campaignId);
      return sendJson(res, 200, { stopped });
    }

    if (method === 'GET' && sub === 'export') {
      const detail = db.getCampaignDetail(campaignId, wsScope);
      const leader = detail.leader || detail.origin;
      const promptText = leader ? leader.prompt_text : detail.origin_prompt;

      // Always resolve the winning candidate's ACTUAL { provider, model } first!
      const actualModelInfo = leader ? db.getPrimaryModelForCandidate(leader.id) : null;
      let exportProvider = actualModelInfo?.provider || '';
      let exportModel = actualModelInfo?.model || '';

      if (!exportProvider || !exportModel || exportProvider === 'simulator') {
        const fallbackReq = detail.provider === 'simulator' ? 'auto' : detail.provider;
        const resolved = llm.resolveProvider(fallbackReq, detail.model);
        exportProvider = resolved.provider;
        exportModel = resolved.model;
      }

      return sendJson(res, 200, {
        campaign_name: detail.name,
        leader_label: leader?.label || 'Origin',
        origin_prompt: detail.origin_prompt,
        leader_prompt: promptText,
        provider: exportProvider,
        model: exportModel,
        metrics: {
          train_score: leader?.train_score ?? null,
          holdout_score: leader?.holdout_score ?? null,
          train_lift: leader?.train_lift ?? 0,
          holdout_lift: leader?.holdout_lift ?? 0,
        },
        snippets: buildExportSnippets({
          promptText,
          provider: exportProvider,
          model: exportModel,
          campaignName: detail.name,
          leaderLabel: leader?.label || 'Origin',
        }),
      });
    }
  }

  return sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
}

function parseRubricSetupResponse(rawText, desiredCount, fallbackContext) {
  const cleaned = String(rawText ?? '')
    .trim()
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
      } catch {
        parsed = null;
      }
    }
  }

  let criteria = Array.isArray(parsed?.criteria)
    ? parsed.criteria.map((c) => String(c).trim()).filter(Boolean).slice(0, 5)
    : [];

  if (criteria.length < 3) {
    criteria = [
      'Directly addresses the user request with concrete, accurate details',
      'Provides actionable, specific recommendations or conclusions',
      'Stays concise and avoids unnecessary filler or fluff',
      'Avoids fabricating unsupported facts or assumptions',
    ];
  }

  let cases = Array.isArray(parsed?.cases)
    ? parsed.cases
        .filter((c) => c && (typeof c.input === 'string' || typeof c === 'string'))
        .map((c, idx) => ({
          id:
            typeof c === 'object' && c.id
              ? String(c.id).trim()
              : `case-${String(idx + 1).padStart(2, '0')}`,
          input: typeof c === 'string' ? c.trim() : String(c.input).trim(),
          ...(typeof c === 'object' && c.reference ? { reference: String(c.reference).trim() } : {}),
        }))
        .filter((c) => c.input.length > 0)
        .slice(0, desiredCount)
    : [];

  while (cases.length < desiredCount) {
    const n = cases.length + 1;
    cases.push({
      id: `case-${String(n).padStart(2, '0')}`,
      input: `Sample test scenario #${n} for: ${String(fallbackContext || 'the target task').slice(0, 120)}`,
    });
  }

  return { criteria, cases };
}

/**
 * Provider-accurate export snippet generator (JavaScript ESM, Python, JSON).
 * Matches exact API endpoint, env var name, and request/response payload schema per provider.
 */
export function buildExportSnippets({ promptText, provider, model, campaignName, leaderLabel }) {
  const prov = String(provider || 'gemini').toLowerCase();
  const escapedJs = JSON.stringify(promptText);
  const escapedPy = JSON.stringify(promptText);

  let resolvedModel = model;
  if (!resolvedModel) {
    if (prov === 'groq') resolvedModel = 'openai/gpt-oss-120b';
    else if (prov === 'openrouter') resolvedModel = 'nvidia/nemotron-3.5-lightning:free';
    else if (prov === 'ollama') resolvedModel = 'llama3.2';
    else resolvedModel = 'gemini-3.5-flash-lite';
  }

  let javascript = '';
  let python = '';

  if (prov === 'groq') {
    javascript = `// LocalPotter Export — ${campaignName} (${leaderLabel} · groq/${resolvedModel})
export const SYSTEM_PROMPT = ${escapedJs};

export async function runOptimizedPrompt(userInput) {
  const apiKey = process.env.GROQ_API_KEY;
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: \`Bearer \${apiKey}\`,
    },
    body: JSON.stringify({
      model: ${JSON.stringify(resolvedModel)},
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userInput },
      ],
      temperature: 0,
    }),
  });
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}`;

    python = `# LocalPotter Export — ${campaignName} (${leaderLabel} · groq/${resolvedModel})
import os, json, urllib.request

SYSTEM_PROMPT = ${escapedPy}

def run_optimized_prompt(user_input: str) -> str:
    api_key = os.environ["GROQ_API_KEY"]
    url = "https://api.groq.com/openai/v1/chat/completions"
    payload = json.dumps({
        "model": ${JSON.stringify(resolvedModel)},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": user_input},
        ],
        "temperature": 0,
    }).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
    )
    with urllib.request.urlopen(req) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data["choices"][0]["message"]["content"]`;
  } else if (prov === 'openrouter') {
    javascript = `// LocalPotter Export — ${campaignName} (${leaderLabel} · openrouter/${resolvedModel})
export const SYSTEM_PROMPT = ${escapedJs};

export async function runOptimizedPrompt(userInput) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: \`Bearer \${apiKey}\`,
      'HTTP-Referer': 'http://127.0.0.1:3850',
      'X-Title': 'LocalPotter',
    },
    body: JSON.stringify({
      model: ${JSON.stringify(resolvedModel)},
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userInput },
      ],
      temperature: 0,
    }),
  });
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? '';
}`;

    python = `# LocalPotter Export — ${campaignName} (${leaderLabel} · openrouter/${resolvedModel})
import os, json, urllib.request

SYSTEM_PROMPT = ${escapedPy}

def run_optimized_prompt(user_input: str) -> str:
    api_key = os.environ["OPENROUTER_API_KEY"]
    url = "https://openrouter.ai/api/v1/chat/completions"
    payload = json.dumps({
        "model": ${JSON.stringify(resolvedModel)},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": user_input},
        ],
        "temperature": 0,
    }).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "HTTP-Referer": "http://127.0.0.1:3850",
            "X-Title": "LocalPotter",
        },
    )
    with urllib.request.urlopen(req) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data["choices"][0]["message"]["content"]`;
  } else if (prov === 'ollama') {
    javascript = `// LocalPotter Export — ${campaignName} (${leaderLabel} · ollama/${resolvedModel})
export const SYSTEM_PROMPT = ${escapedJs};

export async function runOptimizedPrompt(userInput) {
  const res = await fetch('http://127.0.0.1:11434/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ${JSON.stringify(resolvedModel)},
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userInput },
      ],
      stream: false,
      options: { temperature: 0 },
    }),
  });
  const data = await res.json();
  return data.message?.content ?? '';
}`;

    python = `# LocalPotter Export — ${campaignName} (${leaderLabel} · ollama/${resolvedModel})
import json, urllib.request

SYSTEM_PROMPT = ${escapedPy}

def run_optimized_prompt(user_input: str) -> str:
    url = "http://127.0.0.1:11434/api/chat"
    payload = json.dumps({
        "model": ${JSON.stringify(resolvedModel)},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": user_input},
        ],
        "stream": False,
        "options": {"temperature": 0},
    }).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data["message"]["content"]`;
  } else {
    javascript = `// LocalPotter Export — ${campaignName} (${leaderLabel} · gemini/${resolvedModel})
export const SYSTEM_PROMPT = ${escapedJs};

export async function runOptimizedPrompt(userInput) {
  const apiKey = process.env.GEMINI_API_KEY;
  const res = await fetch(
    \`https://generativelanguage.googleapis.com/v1beta/models/${resolvedModel}:generateContent?key=\${apiKey}\`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: userInput }] }],
        generationConfig: { temperature: 0 },
      }),
    }
  );
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
}`;

    python = `# LocalPotter Export — ${campaignName} (${leaderLabel} · gemini/${resolvedModel})
import os, json, urllib.request

SYSTEM_PROMPT = ${escapedPy}

def run_optimized_prompt(user_input: str) -> str:
    api_key = os.environ["GEMINI_API_KEY"]
    url = f"https://generativelanguage.googleapis.com/v1beta/models/${resolvedModel}:generateContent?key={api_key}"
    payload = json.dumps({
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [{"role": "user", "parts": [{"text": user_input}]}],
        "generationConfig": {"temperature": 0},
    }).encode("utf-8")
    req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data["candidates"][0]["content"]["parts"][0]["text"]`;
  }

  const jsonManifest = JSON.stringify(
    {
      studio: 'LocalPotter',
      campaign: campaignName,
      leader: leaderLabel,
      provider: prov,
      model: resolvedModel,
      system_prompt: promptText,
    },
    null,
    2
  );

  return { javascript, python, json: jsonManifest };
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const normalized = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, normalized);

  if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    const fallback = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(fallback)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(fallback).pipe(res);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(fullPath).pipe(res);
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let byteLen = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      byteLen += chunk.length;
      if (byteLen > INPUT_CAPS.maxBodyBytes) {
        rejected = true;
        const err = new Error(`Request payload too large (max ${INPUT_CAPS.maxBodyBytes / 1024}KB).`);
        err.statusCode = 413;
        reject(err);
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (rejected) return;
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON request body.');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}

// Start server directly when invoked as main entrypoint
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const { server, config, llm, ensureOllamaProbed, publicMode } = createAppServer();
  server.listen(config.port, config.host, async () => {
    await ensureOllamaProbed();
    const summary = llm.getProviderSummary();
    const det = summary.detection;
    console.log(
      `LocalPotter running at http://${config.host}:${config.port} (${publicMode ? 'PUBLIC_MODE' : 'LOCAL_MODE'})`
    );
    console.log(
      `Providers: Gemini=${det.gemini} | Groq=${det.groq} | OpenRouter=${det.openrouter} | Ollama=${det.ollama} | Spend: $0.00`
    );
  });
}
