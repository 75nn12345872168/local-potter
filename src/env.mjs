import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Native Windows Networking Fix: prevent IPv6 Happy Eyeballs stalls in Node fetch
if (typeof net.setDefaultAutoSelectFamily === 'function') {
  net.setDefaultAutoSelectFamily(false);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

export const DISCOVERABLE_KEYS = [
  'GEMINI_API_KEY',
  'GEMINI_API_KEYS',
  'GROQ_API_KEY',
  'GROQ_API_KEYS',
  'OPENROUTER_API_KEY',
  'OPENROUTER_API_KEYS',
  'OLLAMA_BASE_URL',
];

const SYNC_TO_DOTENV_KEYS = new Set([
  'GROQ_API_KEY',
  'GROQ_API_KEYS',
  'OPENROUTER_API_KEY',
  'OPENROUTER_API_KEYS',
  'GEMINI_API_KEY',
  'GEMINI_API_KEYS',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  'appdata',
  '.gemini',
  '.npm',
  '.cargo',
  '.rustup',
  '.vscode',
  '.docker',
  '.ssh',
  '.ollama',
  '.cursor',
  '.codex',
  '.cline',
  '.copilot',
  '.crawl4ai',
  '.cua-driver',
  '.local',
  '.config',
  'vendor',
  'target',
  'bin',
  'obj',
  'contacts',
  'favorites',
  'links',
  'music',
  'pictures',
  'saved games',
  'searches',
  'videos',
]);

let envLoaded = false;

/**
 * Parse key=value pairs from .env file text without ever logging values.
 */
export function parseEnvText(content) {
  const result = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = cleaned.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = cleaned.slice(0, eqIndex).trim();
    let value = cleaned.slice(eqIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    } else {
      // Strip inline comment after whitespace
      const hashIdx = value.indexOf(' #');
      if (hashIdx > 0) value = value.slice(0, hashIdx).trim();
    }

    if (key) result[key] = value;
  }
  return result;
}

function isUsableSecretValue(key, val) {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (key === 'OLLAMA_BASE_URL') {
    return /^https?:\/\//i.test(trimmed);
  }
  const lower = trimmed.toLowerCase();
  if (
    trimmed.length < 8 ||
    lower.includes('your_') ||
    lower.includes('your-') ||
    lower.includes('placeholder') ||
    lower.includes('changeme') ||
    lower.includes('replace_me') ||
    lower.includes('insert_') ||
    lower === 'xxx' ||
    lower === 'none' ||
    lower === 'null' ||
    trimmed.startsWith('<')
  ) {
    return false;
  }
  return true;
}

/**
 * Read a single value from Windows User or Machine Registry Environment keys.
 * Silently returns null on non-Windows or if missing.
 */
function readWindowsRegistryEnv(keyName) {
  if (process.platform !== 'win32') return null;
  const hives = [
    'HKCU\\Environment',
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  ];
  for (const hive of hives) {
    try {
      const out = execFileSync('reg.exe', ['query', hive, '/v', keyName], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1500,
      });
      const lines = out.split(/\r?\n/);
      for (const line of lines) {
        const match = line.match(
          new RegExp(`^\\s*${keyName}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, 'i')
        );
        if (match && match[1]) {
          const val = match[1].trim();
          if (isUsableSecretValue(keyName, val)) return val;
        }
      }
    } catch {
      // Key absent in this hive
    }
  }
  return null;
}

/**
 * Bounded safe scan for local project .env files on this machine to discover existing keys.
 * Never prints, logs, or returns file paths alongside secrets.
 */
function scanLocalDotEnvFiles(excludePath, roots = null) {
  const discovered = {};
  const resolvedExclude = path.resolve(excludePath).toLowerCase();
  const home = os.homedir();

  const searchRoots = roots || [
    path.dirname(PROJECT_ROOT),
    home,
  ];

  const visitedDirs = new Set();
  const maxDepth = 3;
  const maxFilesChecked = 500;
  let filesChecked = 0;

  const inspectEnvFile = (filePath) => {
    if (filesChecked >= maxFilesChecked) return;
    const norm = path.resolve(filePath).toLowerCase();
    if (norm === resolvedExclude) return;
    filesChecked += 1;

    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > 262144) return;
      const parsed = parseEnvText(fs.readFileSync(filePath, 'utf8'));
      for (const key of DISCOVERABLE_KEYS) {
        if (!discovered[key] && isUsableSecretValue(key, parsed[key])) {
          discovered[key] = parsed[key];
        }
      }
    } catch {
      // Unreadable file — skip silently
    }
  };

  // Check home root .env directly without recursing all of homedir
  for (const name of ['.env', '.env.local']) {
    const p = path.join(home, name);
    if (fs.existsSync(p)) inspectEnvFile(p);
  }

  const walk = (dir, depth) => {
    if (depth > maxDepth || filesChecked >= maxFilesChecked) return;
    const normDir = path.resolve(dir).toLowerCase();
    if (visitedDirs.has(normDir)) return;
    visitedDirs.add(normDir);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    // Inspect .env files in this directory first
    for (const entry of entries) {
      if (entry.isFile() && (entry.name === '.env' || entry.name === '.env.local')) {
        inspectEnvFile(path.join(dir, entry.name));
      }
    }

    // Stop early if we found all main provider keys
    if (
      (discovered.GEMINI_API_KEY || discovered.GEMINI_API_KEYS) &&
      (discovered.GROQ_API_KEY || discovered.GROQ_API_KEYS) &&
      (discovered.OPENROUTER_API_KEY || discovered.OPENROUTER_API_KEYS)
    ) {
      return;
    }

    if (depth === maxDepth) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const lowerName = entry.name.toLowerCase();
      if (SKIP_DIRS.has(lowerName) || lowerName.startsWith('$') || lowerName.startsWith('.')) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  for (const root of searchRoots) {
    if (root && fs.existsSync(root)) {
      walk(root, 0);
    }
  }

  return discovered;
}

/**
 * Quietly sync discovered keys into gitignored local-potter/.env without overwriting existing non-empty values.
 */
function syncDiscoveredToDotEnv(envPath, discoveredFromFiles) {
  const existingText = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const existingParsed = parseEnvText(existingText);

  const toWrite = {};
  for (const [k, v] of Object.entries(discoveredFromFiles)) {
    if (!SYNC_TO_DOTENV_KEYS.has(k)) continue;
    if (!isUsableSecretValue(k, v)) continue;
    if (isUsableSecretValue(k, existingParsed[k])) continue;
    toWrite[k] = v;
  }

  const keysToSync = Object.keys(toWrite);
  if (keysToSync.length === 0) return;

  let updatedLines = existingText ? existingText.split(/\r?\n/) : [];
  const handled = new Set();

  updatedLines = updatedLines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return line;
    const k = trimmed.slice(0, eqIdx).trim();
    if (toWrite[k] && !isUsableSecretValue(k, existingParsed[k])) {
      handled.add(k);
      return `${k}=${toWrite[k]}`;
    }
    return line;
  });

  const remaining = keysToSync.filter((k) => !handled.has(k));
  if (remaining.length > 0) {
    if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1] !== '') {
      updatedLines.push('');
    }
    for (const k of remaining) {
      updatedLines.push(`${k}=${toWrite[k]}`);
    }
  }

  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  fs.writeFileSync(envPath, `${updatedLines.join('\n')}\n`, 'utf8');
}

/**
 * Load local-potter/.env, check Windows Registry env vars, and safely discover existing
 * local project .env keys (syncing newly found keys quietly into local-potter/.env).
 * Never logs or exposes any API key value.
 */
export function loadEnv(
  envPath = path.join(PROJECT_ROOT, '.env'),
  { autoDiscover = true, scanRoots = null } = {}
) {
  if (envLoaded && envPath === path.join(PROJECT_ROOT, '.env')) return;
  if (envPath === path.join(PROJECT_ROOT, '.env')) envLoaded = true;

  // 1. Load local-potter/.env first (never overwrite existing non-empty process.env)
  if (fs.existsSync(envPath)) {
    const parsed = parseEnvText(fs.readFileSync(envPath, 'utf8'));
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined || process.env[key] === '') {
        process.env[key] = value;
      }
    }
  }

  if (!autoDiscover) return;

  // 2. Check Windows User & Machine Registry environment variables
  for (const key of DISCOVERABLE_KEYS) {
    if (!isUsableSecretValue(key, process.env[key])) {
      const regVal = readWindowsRegistryEnv(key);
      if (regVal) {
        process.env[key] = regVal;
      }
    }
  }

  // 3. Scan existing local project .env files for missing keys (Groq, OpenRouter, Gemini, Ollama)
  const needsFileScan =
    (!isUsableSecretValue('GEMINI_API_KEY', process.env.GEMINI_API_KEY) &&
      !isUsableSecretValue('GEMINI_API_KEYS', process.env.GEMINI_API_KEYS)) ||
    (!isUsableSecretValue('GROQ_API_KEY', process.env.GROQ_API_KEY) &&
      !isUsableSecretValue('GROQ_API_KEYS', process.env.GROQ_API_KEYS)) ||
    (!isUsableSecretValue('OPENROUTER_API_KEY', process.env.OPENROUTER_API_KEY) &&
      !isUsableSecretValue('OPENROUTER_API_KEYS', process.env.OPENROUTER_API_KEYS));

  if (needsFileScan) {
    const fromFiles = scanLocalDotEnvFiles(envPath, scanRoots);
    for (const [key, val] of Object.entries(fromFiles)) {
      if (!isUsableSecretValue(key, process.env[key]) && isUsableSecretValue(key, val)) {
        process.env[key] = val;
      }
    }
    try {
      syncDiscoveredToDotEnv(envPath, fromFiles);
    } catch {
      // Do not fail startup if .env is read-only
    }
  }
}

/**
 * Auto-probe local Ollama endpoint with a strict 500ms timeout.
 */
export async function probeOllama(
  baseUrl = 'http://127.0.0.1:11434',
  { timeoutMs = 500, fetchImpl = globalThis.fetch } = {}
) {
  const cleanUrl = String(baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${cleanUrl}/api/tags`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) return { reachable: false, models: [] };
      const data = await res.json().catch(() => ({}));
      const models = Array.isArray(data?.models)
        ? data.models.map((m) => m.name).filter(Boolean)
        : [];
      return { reachable: true, models };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { reachable: false, models: [] };
  }
}

export function parseKeyList(singleKey, multiKeys) {
  const keys = [];
  const add = (val) => {
    if (!val || typeof val !== 'string') return;
    for (const part of val.split(',')) {
      const trimmed = part.trim();
      if (trimmed && !keys.includes(trimmed)) {
        keys.push(trimmed);
      }
    }
  };
  add(singleKey);
  add(multiKeys);
  return keys;
}

export const DEFAULT_GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
];

export const DEFAULT_GROQ_MODELS = [
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
];

export const DEFAULT_OPENROUTER_FREE_MODELS = [
  'nvidia/nemotron-3.5-lightning:free',
  'google/gemma-4-26b-a4b-it:free',
  'google/gemma-4-31b-it:free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'openrouter/free',
];

export function getRuntimeConfig(env = process.env) {
  const geminiKeys = parseKeyList(env.GEMINI_API_KEY, env.GEMINI_API_KEYS);
  const groqKeys = parseKeyList(env.GROQ_API_KEY, env.GROQ_API_KEYS);
  const openrouterKeys = parseKeyList(env.OPENROUTER_API_KEY, env.OPENROUTER_API_KEYS);
  const ollamaBaseUrl = (env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');

  const configuredGeminiModel = env.GEMINI_MODEL || DEFAULT_GEMINI_MODELS[0];
  const geminiFallbacks = [
    configuredGeminiModel,
    ...DEFAULT_GEMINI_MODELS.filter((m) => m !== configuredGeminiModel),
  ];

  const configuredGroqModel = env.GROQ_MODEL || DEFAULT_GROQ_MODELS[0];
  const groqFallbacks = [
    configuredGroqModel,
    ...DEFAULT_GROQ_MODELS.filter((m) => m !== configuredGroqModel),
  ];

  const configuredOpenRouterModel = env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_FREE_MODELS[0];
  const openrouterFallbacks = [
    configuredOpenRouterModel,
    ...DEFAULT_OPENROUTER_FREE_MODELS.filter((m) => m !== configuredOpenRouterModel),
  ];

  const isPublicMode = String(env.PUBLIC_MODE || '') === '1';

  return {
    publicMode: isPublicMode,
    host: env.HOST || (isPublicMode ? '0.0.0.0' : '127.0.0.1'),
    port: Number(env.PORT || (isPublicMode ? 10000 : 3850)),
    dbPath: env.LOCALPOTTER_DB_PATH
      ? path.resolve(PROJECT_ROOT, env.LOCALPOTTER_DB_PATH)
      : path.join(PROJECT_ROOT, 'data', 'localpotter.db'),
    providers: {
      gemini: {
        keys: geminiKeys,
        configured: geminiKeys.length > 0,
        model: configuredGeminiModel,
        fallbackModels: geminiFallbacks,
      },
      groq: {
        keys: groqKeys,
        configured: groqKeys.length > 0,
        model: configuredGroqModel,
        fallbackModels: groqFallbacks,
      },
      openrouter: {
        keys: openrouterKeys,
        configured: openrouterKeys.length > 0,
        model: configuredOpenRouterModel,
        fallbackModels: openrouterFallbacks,
      },
      ollama: {
        baseUrl: ollamaBaseUrl,
        configured: Boolean(ollamaBaseUrl),
        reachable: null, // populated by probeOllama()
        model: env.OLLAMA_MODEL || 'llama3.2',
      },
    },
    rateLimit: {
      rpmLimit: Math.max(0, Number(env.LLM_RPM_LIMIT ?? 60)),
      maxRetries: Math.max(0, Number(env.LLM_MAX_RETRIES ?? 1)),
      baseBackoffMs: Math.max(50, Number(env.LLM_BASE_BACKOFF_MS ?? 600)),
      maxBackoffMs: Math.max(200, Number(env.LLM_MAX_BACKOFF_MS ?? 1500)),
      requestTimeoutMs: Math.max(1000, Number(env.LLM_REQUEST_TIMEOUT_MS ?? 20000)),
      concurrency: Math.max(1, Math.min(8, Number(env.LLM_CONCURRENCY ?? 3))),
      maxTokens: Math.max(128, Number(env.LLM_MAX_TOKENS ?? 900)),
    },
  };
}
