/* LocalPotter Frontend — Vanilla JS ESM (Zero Build Step) */
import { SUPPORTED_LANGS, t } from '/i18n.js';

const savedLang = (() => {
  try {
    const v = localStorage.getItem('localpotter_ui_lang');
    return SUPPORTED_LANGS.includes(v) ? v : 'en';
  } catch {
    return 'en';
  }
})();

const state = {
  uiLang: savedLang,
  health: null,
  campaigns: [],
  activeCampaignId: null,
  activeCampaign: null,
  activeProgress: null,
  activeTab: 'pipeline',
  exportData: null,
  activeSnippet: 'javascript',
  exportView: 'diff',
  newEvalMode: 'structured_json',
  newCasesJsonView: false,
  newCases: [
    { id: 'case-01', input: '' },
    { id: 'case-02', input: '' },
  ],
  pollTimer: null,
};

const tr = (key, vars) => t(state.uiLang, key, vars);

const BYOK_STORAGE_KEY = 'localpotter_byok_keys';

function loadByokKeys() {
  try {
    const raw = sessionStorage.getItem(BYOK_STORAGE_KEY);
    if (!raw) return { groq: '', gemini: '', openrouter: '' };
    const parsed = JSON.parse(raw);
    return {
      groq: String(parsed?.groq || '').trim(),
      gemini: String(parsed?.gemini || '').trim(),
      openrouter: String(parsed?.openrouter || '').trim(),
    };
  } catch {
    return { groq: '', gemini: '', openrouter: '' };
  }
}

function saveByokKeys(keys) {
  try {
    sessionStorage.setItem(BYOK_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // ignore storage errors
  }
  updateByokBadge();
}

function clearByokKeys() {
  try {
    sessionStorage.removeItem(BYOK_STORAGE_KEY);
  } catch {
    // ignore
  }
  updateByokBadge();
}

function getByokHeaders() {
  const k = loadByokKeys();
  const headers = {};
  if (k.groq) headers['x-byok-groq'] = k.groq;
  if (k.gemini) headers['x-byok-gemini'] = k.gemini;
  if (k.openrouter) headers['x-byok-openrouter'] = k.openrouter;
  return headers;
}

function hasAnyByok() {
  const k = loadByokKeys();
  return Boolean(k.groq || k.gemini || k.openrouter);
}

function updateByokBadge() {
  const badge = $('#byok-status-badge');
  if (!badge) return;
  const active = hasAnyByok();
  badge.textContent = active ? tr('byokActive') : tr('freePool');
  badge.className = `pill ${active ? 'pill-green' : 'pill-neutral'}`;
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

async function api(path, opts = {}) {
  const sendByok =
    path.includes('/run') ||
    path.includes('/step') ||
    path.includes('/generate-rubric-setup') ||
    path.includes('/health');
  const byokHeaders = sendByok ? getByokHeaders() : {};
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...byokHeaders, ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtPct(v) {
  return v === null || v === undefined ? '—' : `${Number(v).toFixed(1)}%`;
}

function fmtLift(v) {
  if (v === null || v === undefined) return '—';
  const n = Number(v);
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(1)}pp`;
}

// ---- Bootstrap ----

async function init() {
  applyUiLanguage(state.uiLang);
  bindEvents();
  connectSSE();
  await refreshHealth();
  await refreshCampaigns();
  if (state.campaigns.length > 0) {
    await selectCampaign(state.campaigns[0].id);
  }
}

function applyUiLanguage(lang) {
  const clean = SUPPORTED_LANGS.includes(lang) ? lang : 'en';
  state.uiLang = clean;
  try {
    localStorage.setItem('localpotter_ui_lang', clean);
  } catch {
    // ignore storage failures
  }
  document.documentElement.lang = clean;
  document.documentElement.dir = clean === 'ar' ? 'rtl' : 'ltr';

  $$('[data-ui-lang]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.uiLang === clean);
  });

  $$('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n;
    if (key) el.textContent = tr(key);
  });
  updateByokBadge();

  // Re-render dynamic views so badges/labels reflect the chosen language immediately
  if (state.campaigns.length > 0) renderSidebarCampaigns();
  if (state.activeCampaign) {
    renderStatusBar();
    renderActiveTab();
  }
}

function connectSSE() {
  try {
    const es = new EventSource('/api/events');
    es.onmessage = async (msg) => {
      const ev = JSON.parse(msg.data);
      if (ev.type === 'connected') return;
      if (ev.type === 'eval_progress') {
        if (state.activeCampaignId && Number(ev.campaignId) === Number(state.activeCampaignId)) {
          state.activeProgress = ev.progress || null;
          renderLiveProgress();
        }
        await refreshHealth();
        return;
      }
      await refreshHealth();
      await refreshCampaigns();
      if (state.activeCampaignId && Number(ev.campaignId) === Number(state.activeCampaignId)) {
        await loadCampaignDetail(state.activeCampaignId);
      }
    };
  } catch {
    // Fallback to polling when running
  }
}

function bindEvents() {
  // Language switcher (AR | EN | FR)
  $$('[data-ui-lang]').forEach((btn) => {
    btn.addEventListener('click', () => applyUiLanguage(btn.dataset.uiLang));
  });

  // Tabs
  $$('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.dataset.tab;
      $$('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderActiveTab();
    });
  });

  // BYOK Modal handlers (sessionStorage only)
  $('#btn-byok').addEventListener('click', () => {
    const keys = loadByokKeys();
    $('#byok-groq').value = keys.groq;
    $('#byok-gemini').value = keys.gemini;
    $('#byok-openrouter').value = keys.openrouter;
    $('#byok-feedback').textContent = '';
    $('#modal-byok').style.display = 'flex';
  });

  $('#form-byok').addEventListener('submit', async (e) => {
    e.preventDefault();
    saveByokKeys({
      groq: $('#byok-groq').value.trim(),
      gemini: $('#byok-gemini').value.trim(),
      openrouter: $('#byok-openrouter').value.trim(),
    });
    $('#byok-feedback').textContent = tr('byokSavedMsg');
    await refreshHealth();
    setTimeout(() => {
      $('#modal-byok').style.display = 'none';
    }, 500);
  });

  $('#btn-byok-clear').addEventListener('click', async () => {
    clearByokKeys();
    $('#byok-groq').value = '';
    $('#byok-gemini').value = '';
    $('#byok-openrouter').value = '';
    $('#byok-feedback').textContent = tr('byokClearedMsg');
    await refreshHealth();
  });

  // Modals
  $('#btn-new-campaign').addEventListener('click', () => openNewModal());
  $('#btn-welcome-new').addEventListener('click', () => openNewModal());
  $('#btn-compare').addEventListener('click', () => openCompareModal());
  $('#btn-quick-sample').addEventListener('click', () => quickCreateSample());

  $$('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeModal).style.display = 'none';
    });
  });

  // New Campaign mode toggle
  $$('[data-eval-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setNewEvalMode(btn.dataset.evalMode));
  });

  // Smart Setup from Goal (Rubric + 6 Cases)
  $('#btn-smart-setup').addEventListener('click', async () => {
    const btn = $('#btn-smart-setup');
    const status = $('#smart-setup-status');
    const errBox = $('#modal-new-error');
    errBox.style.display = 'none';
    const campaignGoal = $('#input-campaign-goal').value.trim();
    const originPrompt = $('#input-origin-prompt').value.trim();
    if (!campaignGoal && !originPrompt) {
      errBox.textContent = 'Enter a Campaign Goal (or Origin Prompt) first.';
      errBox.style.display = 'block';
      return;
    }
    btn.disabled = true;
    status.textContent = 'Generating binary criteria & 6 diverse test cases...';
    try {
      const res = await api('/api/generate-rubric-setup', {
        method: 'POST',
        body: JSON.stringify({
          originPrompt,
          campaignGoal,
          count: 6,
          provider: $('#input-provider').value,
          targetLanguage: $('#input-target-language').value,
        }),
      });
      $('#input-rubric-criteria').value = (res.criteria || []).join('\n');
      state.newCases = (res.cases || []).map((c, idx) => ({
        id: c.id || `case-${String(idx + 1).padStart(2, '0')}`,
        input: c.input || '',
      }));
      if (state.newCasesJsonView) {
        $('#input-rubric-json').value = JSON.stringify(state.newCases, null, 2);
      } else {
        renderCaseCards();
      }
      status.textContent = `Generated ${res.criteria.length} criteria & ${state.newCases.length} cases (${res.cached ? 'cache' : res.provider})`;
    } catch (err) {
      status.textContent = '';
      errBox.textContent = err.message;
      errBox.style.display = 'block';
    } finally {
      btn.disabled = false;
    }
  });

  // Plain-Text Case Cards controls
  $('#btn-add-case').addEventListener('click', () => {
    if (state.newCasesJsonView) syncCasesFromJson();
    const nextNum = state.newCases.length + 1;
    state.newCases.push({ id: `case-${String(nextNum).padStart(2, '0')}`, input: '' });
    if (state.newCasesJsonView) {
      $('#input-rubric-json').value = JSON.stringify(state.newCases, null, 2);
    } else {
      renderCaseCards();
    }
  });

  $('#btn-toggle-cases-json').addEventListener('click', () => {
    const errBox = $('#modal-new-error');
    errBox.style.display = 'none';
    if (!state.newCasesJsonView) {
      $('#input-rubric-json').value = JSON.stringify(state.newCases, null, 2);
      $('#case-cards-list').style.display = 'none';
      $('#input-rubric-json').style.display = 'block';
      $('#btn-toggle-cases-json').textContent = 'Card View';
      state.newCasesJsonView = true;
    } else {
      try {
        syncCasesFromJson();
        $('#input-rubric-json').style.display = 'none';
        $('#case-cards-list').style.display = 'flex';
        $('#btn-toggle-cases-json').textContent = 'JSON View';
        state.newCasesJsonView = false;
        renderCaseCards();
      } catch (err) {
        errBox.textContent = `Invalid JSON in Cases view: ${err.message}`;
        errBox.style.display = 'block';
      }
    }
  });

  // Save Calibrated Rubric (unlocked before Round 1)
  $('#btn-save-rubric').addEventListener('click', async () => {
    if (!state.activeCampaignId) return;
    const status = $('#calibration-status');
    const lines = $('#calibration-rubric-text')
      .value.split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      status.textContent = 'Add at least 1 binary rubric criterion.';
      return;
    }
    status.textContent = 'Saving calibrated rubric...';
    try {
      await api(`/api/campaigns/${state.activeCampaignId}/rubric`, {
        method: 'PATCH',
        body: JSON.stringify({ rubricCriteria: lines }),
      });
      status.textContent = 'Saved! Origin will be re-scored cleanly with these criteria on next Run.';
      await refreshCampaigns();
      await loadCampaignDetail(state.activeCampaignId);
    } catch (err) {
      status.textContent = `Error: ${err.message}`;
    }
  });

  // New Campaign form
  $('#btn-load-sample-modal').addEventListener('click', async () => {
    const sample = await api('/api/sample-dataset');
    $('#input-name').value = sample.name;
    $('#input-origin-prompt').value = sample.origin_prompt;
    $('#input-dataset').value = JSON.stringify(sample.records, null, 2);
  });

  $('#input-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    $('#input-dataset').value = text;
    if (!$('#input-name').value.trim()) {
      $('#input-name').value = file.name.replace(/\.[^.]+$/, '');
    }
  });

  $('#form-new-campaign').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errBox = $('#modal-new-error');
    errBox.style.display = 'none';
    try {
      const name = $('#input-name').value.trim();
      const origin_prompt = $('#input-origin-prompt').value.trim();
      if (!name) throw new Error('Campaign Name is required.');
      if (!origin_prompt) throw new Error('Origin Prompt is required.');

      const payload = {
        name,
        origin_prompt,
        eval_mode: state.newEvalMode,
        target_language: $('#input-target-language').value,
        normalize_text: Boolean($('#input-normalize-text')?.checked ?? true),
        provider: $('#input-provider').value,
        target_rounds: Number($('#input-rounds').value),
        candidates_per_round: Number($('#input-candidates').value),
        tries_per_record: Number($('#input-tries').value),
      };

      if (state.newEvalMode === 'rubric_judge') {
        const criteria = $('#input-rubric-criteria')
          .value.split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (criteria.length === 0) {
          throw new Error('Provide at least 1 binary rubric criterion (or click Smart Setup from Goal).');
        }
        if (state.newCasesJsonView) {
          syncCasesFromJson();
        }
        const validCases = state.newCases
          .map((c, idx) => ({
            id: c.id || `case-${String(idx + 1).padStart(2, '0')}`,
            input: String(c.input || '').trim(),
            ...(c.reference ? { reference: c.reference } : {}),
          }))
          .filter((c) => c.input.length > 0);
        if (validCases.length < 2) {
          throw new Error('Add at least 2 plain-text test cases so Train/Holdout splits are non-empty.');
        }
        payload.campaign_goal = $('#input-campaign-goal').value.trim();
        payload.rubric_criteria = criteria;
        payload.dataset = validCases;
      } else {
        const rawDataset = $('#input-dataset').value.trim();
        if (!rawDataset) throw new Error('Dataset (JSON or CSV) is required.');
        payload.dataset = rawDataset;
      }

      const { campaign } = await api('/api/campaigns', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      $('#modal-new').style.display = 'none';
      await refreshCampaigns();
      await selectCampaign(campaign.id);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.style.display = 'block';
    }
  });

  // Campaign Controls
  $('#btn-step-round').addEventListener('click', () => triggerRun('step'));
  $('#btn-run-all').addEventListener('click', () => triggerRun('all'));
  $('#btn-stop-run').addEventListener('click', async () => {
    if (!state.activeCampaignId) return;
    await api(`/api/campaigns/${state.activeCampaignId}/stop`, { method: 'POST' });
    await loadCampaignDetail(state.activeCampaignId);
  });
  $('#btn-delete-campaign').addEventListener('click', async () => {
    if (!state.activeCampaignId) return;
    if (!confirm('Delete this campaign and all its evaluations?')) return;
    await api(`/api/campaigns/${state.activeCampaignId}`, { method: 'DELETE' });
    state.activeCampaignId = null;
    state.activeCampaign = null;
    await refreshCampaigns();
    if (state.campaigns.length > 0) {
      await selectCampaign(state.campaigns[0].id);
    } else {
      renderEmpty();
    }
  });

  // Records filters
  ['#filter-candidate', '#filter-split', '#filter-status'].forEach((sel) => {
    $(sel).addEventListener('change', () => loadRecordsTab());
  });

  // Export view toggle (Visual Diff vs Side-by-Side)
  $$('[data-export-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.exportView = btn.dataset.exportView;
      $$('[data-export-view]').forEach((b) => b.classList.toggle('active', b === btn));
      renderExportView();
    });
  });

  // Export snippet tabs & copy buttons
  $$('[data-snippet]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeSnippet = btn.dataset.snippet;
      $$('[data-snippet]').forEach((b) => b.classList.toggle('active', b === btn));
      renderExportSnippet();
    });
  });

  $('#btn-copy-prompt').addEventListener('click', () => {
    if (!state.exportData) return;
    copyText(state.exportData.leader_prompt, $('#btn-copy-prompt'), 'Copy Prompt');
  });
  $('#btn-copy-snippet').addEventListener('click', () => {
    if (!state.exportData) return;
    copyText(
      state.exportData.snippets[state.activeSnippet] || '',
      $('#btn-copy-snippet'),
      'Copy Snippet'
    );
  });
}

async function copyText(text, btn, originalLabel) {
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied!';
    setTimeout(() => {
      btn.textContent = originalLabel;
    }, 1500);
  } catch {
    alert('Clipboard copy failed; select and copy manually.');
  }
}

// ---- Data Loading ----

async function refreshHealth() {
  state.health = await api('/api/health');
  const llm = state.health.llm;
  const cache = state.health.cache;
  $('#sidebar-engine').textContent = `${llm.active_provider} (${llm.active_model})`;
  $('#sidebar-cache-entries').textContent = `${cache.entries} (${cache.cacheHitPct}% hit)`;

  // Bottom-left provider strip: Groq ✓ | Gemini ✓ | OpenRouter ✓ | Ollama (with short HTTP error tooltip)
  const sidebarProv = $('#sidebar-providers');
  if (sidebarProv && Array.isArray(llm.providers)) {
    const core = llm.providers.filter((p) => p.id !== 'simulator');
    sidebarProv.innerHTML = core
      .map((p) => {
        const mark = p.detected ? (p.status === 'degraded' ? '!' : '✓') : '';
        const errHint = p.last_error
          ? ` (${p.last_error}${p.cooldown_sec ? ` · ${p.cooldown_sec}s cooldown` : ''})`
          : '';
        const title = `${p.short_label || p.id}: ${p.status}${errHint} · ${p.model}`;
        return `<span class="prov-tag ${escapeHtml(p.status)}" title="${escapeHtml(title)}" data-tooltip="${escapeHtml(title)}">${escapeHtml(
          p.short_label || p.id
        )}${mark ? ` ${mark}` : ''}</span>`;
      })
      .join('<span class="prov-sep">|</span>');
  }

  const strip = $('#provider-strip');
  if (strip) {
    strip.innerHTML = llm.providers
      .map((p) => {
        const cls =
          p.status === 'active'
            ? 'pill-green'
            : p.status === 'standby'
              ? 'pill-holdout'
              : p.status === 'degraded'
                ? 'pill-amber'
                : 'pill-neutral';
        return `<span class="pill ${cls}">${escapeHtml(p.label)}: ${escapeHtml(p.status)}</span>`;
      })
      .join('');
  }
}

async function refreshCampaigns() {
  const data = await api('/api/campaigns');
  state.campaigns = data.campaigns || [];
  renderSidebarCampaigns();
}

async function selectCampaign(id) {
  state.activeCampaignId = Number(id);
  renderSidebarCampaigns();
  await loadCampaignDetail(id);
}

async function loadCampaignDetail(id) {
  const data = await api(`/api/campaigns/${id}`);
  state.activeCampaign = data.campaign;
  state.activeProgress = data.progress || null;
  renderStatusBar();
  renderActiveTab();
  renderLiveProgress();

  if (state.activeCampaign.status === 'running') {
    if (!state.pollTimer) {
      state.pollTimer = setInterval(() => {
        if (state.activeCampaignId) loadCampaignDetail(state.activeCampaignId);
      }, 1500);
    }
  } else if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function renderLiveProgress() {
  const banner = $('#live-progress-banner');
  if (!banner) return;
  const p = state.activeProgress;
  const isRunning = state.activeCampaign?.status === 'running';
  if (!isRunning || !p) {
    banner.style.display = 'none';
    return;
  }
  const pct = p.total > 0 ? Math.min(100, Math.round((p.completed / p.total) * 100)) : 0;
  $('#live-progress-text').textContent =
    p.message || `Evaluating ${p.completed} / ${p.total} rows · provider: ${p.provider || 'auto'}`;
  $('#live-progress-pct').textContent = `${pct}%`;
  $('#live-progress-fill').style.width = `${pct}%`;
  banner.style.display = 'block';
}

async function triggerRun(mode) {
  if (!state.activeCampaignId) return;
  try {
    await api(`/api/campaigns/${state.activeCampaignId}/run`, {
      method: 'POST',
      body: JSON.stringify({ mode, async: true }),
    });
    await loadCampaignDetail(state.activeCampaignId);
  } catch (err) {
    alert(err.message);
  }
}

function openNewModal() {
  $('#modal-new-error').style.display = 'none';
  $('#smart-setup-status').textContent = '';
  setNewEvalMode(state.newEvalMode);
  renderCaseCards();
  $('#modal-new').style.display = 'flex';
}

function setNewEvalMode(mode) {
  state.newEvalMode = mode === 'rubric_judge' ? 'rubric_judge' : 'structured_json';
  $$('[data-eval-mode]').forEach((b) =>
    b.classList.toggle('active', b.dataset.evalMode === state.newEvalMode)
  );
  const isRubric = state.newEvalMode === 'rubric_judge';
  $('#rubric-mode-section').style.display = isRubric ? 'block' : 'none';
  $('#json-mode-section').style.display = isRubric ? 'none' : 'block';
  if (isRubric && !state.newCasesJsonView) {
    renderCaseCards();
  }
}

function syncCasesFromJson() {
  const parsed = JSON.parse($('#input-rubric-json').value || '[]');
  if (!Array.isArray(parsed)) throw new Error('Expected a JSON array of test cases.');
  state.newCases = parsed.map((c, idx) => ({
    id: (c && c.id) || `case-${String(idx + 1).padStart(2, '0')}`,
    input: typeof c === 'string' ? c : String(c?.input || ''),
    ...(c?.reference ? { reference: String(c.reference) } : {}),
  }));
}

function renderCaseCards() {
  const list = $('#case-cards-list');
  if (!list) return;
  list.innerHTML = state.newCases
    .map(
      (c, idx) => `
      <div class="case-card" data-case-idx="${idx}">
        <div class="case-card-head">
          <strong>${escapeHtml(c.id || `case-${String(idx + 1).padStart(2, '0')}`)}</strong>
          <button type="button" class="btn btn-ghost btn-sm btn-del-case" data-del-idx="${idx}" title="Remove case">✕</button>
        </div>
        <textarea rows="2" dir="auto" class="case-input-area" data-input-idx="${idx}" placeholder="Paste plain-text prompt input or scenario here (no JSON escaping needed)...">${escapeHtml(c.input || '')}</textarea>
      </div>`
    )
    .join('');

  list.querySelectorAll('.case-input-area').forEach((ta) => {
    ta.addEventListener('input', (e) => {
      const i = Number(e.target.dataset.inputIdx);
      if (state.newCases[i]) state.newCases[i].input = e.target.value;
    });
  });

  list.querySelectorAll('.btn-del-case').forEach((btn) => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.delIdx);
      if (state.newCases.length <= 2) return;
      state.newCases.splice(i, 1);
      renderCaseCards();
    });
  });
}

async function quickCreateSample() {
  const sample = await api('/api/sample-dataset');
  const hasLiveProvider = state.health?.llm?.providers?.some(
    (p) => p.id !== 'simulator' && p.detected
  );
  const { campaign } = await api('/api/campaigns', {
    method: 'POST',
    body: JSON.stringify({
      name: sample.name,
      description: sample.description,
      origin_prompt: sample.origin_prompt,
      dataset: sample.records,
      provider: hasLiveProvider ? 'auto' : 'simulator',
      target_rounds: 2,
      candidates_per_round: 2,
      tries_per_record: 1,
    }),
  });
  await refreshCampaigns();
  await selectCampaign(campaign.id);
}

async function openCompareModal() {
  const { campaigns } = await api('/api/compare');
  const tbody = $('#compare-body');
  if (!campaigns || campaigns.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="muted">No campaigns to compare yet.</td></tr>';
  } else {
    tbody.innerHTML = campaigns
      .map((c) => {
        const oTrain = fmtPct(c.origin?.train_score);
        const oOos = fmtPct(c.origin?.holdout_score);
        const lTrain = fmtPct(c.leader?.train_score);
        const lOos = fmtPct(c.leader?.holdout_score);
        const tLift = fmtLift(c.leader?.train_lift);
        const hLift = fmtLift(c.leader?.holdout_lift);
        return `
          <tr>
            <td><strong>${escapeHtml(c.name)}</strong></td>
            <td>${escapeHtml(c.provider)}</td>
            <td>Round ${c.current_round} of ${c.target_rounds}</td>
            <td>${oTrain} / ${oOos}</td>
            <td><strong>${escapeHtml(c.leader?.label || '—')}</strong> (${lTrain} / ${lOos})</td>
            <td class="${(c.leader?.holdout_lift || 0) >= 0 ? 'text-green' : 'text-red'}">${tLift} / ${hLift}</td>
            <td>${c.stats.cache_hit_pct}%</td>
            <td class="text-green">$0.00</td>
          </tr>`;
      })
      .join('');
  }
  $('#modal-compare').style.display = 'flex';
}

// ---- Rendering ----

function renderEmpty() {
  $('#empty-state').style.display = 'block';
  $('#campaign-controls').style.display = 'none';
  $$('.tab-panel').forEach((p) => (p.style.display = 'none'));
  $('#status-state').textContent = 'IDLE';
  $('#status-state').className = 'pill pill-idle';
  $('#status-rounds').textContent = '0 / 0';
  $('#status-candidates').textContent = '0';
  $('#status-leader').textContent = '—';
  $('#status-lift').textContent = 'Train — · OOS —';
}

function renderSidebarCampaigns() {
  const el = $('#campaign-list');
  if (state.campaigns.length === 0) {
    el.innerHTML =
      '<div class="empty-hint">No campaigns yet. Click <strong>+ New Campaign</strong> to begin.</div>';
    return;
  }

  el.innerHTML = state.campaigns
    .map((c) => {
      const active = Number(c.id) === Number(state.activeCampaignId) ? 'active' : '';
      const lift = c.leader ? fmtLift(c.leader.holdout_lift) : '—';
      return `
        <div class="campaign-item ${active}" data-id="${c.id}">
          <div class="campaign-item-top">
            <div class="campaign-item-name">${escapeHtml(c.name)}</div>
            <span class="pill pill-${c.status}">${escapeHtml(c.status)}</span>
          </div>
          <div class="campaign-item-meta">
            <span>Round ${c.current_round} of ${c.target_rounds}</span>
            <span>${c.stats.total_tokens} tok · ${c.stats.cache_hit_pct}% cache</span>
          </div>
          <div class="campaign-item-meta" style="margin-top:3px;">
            <span>Leader: ${escapeHtml(c.leader?.label || 'Origin')}</span>
            <span class="${(c.leader?.holdout_lift || 0) > 0 ? 'text-green' : ''}">OOS ${lift}</span>
          </div>
        </div>`;
    })
    .join('');

  el.querySelectorAll('.campaign-item').forEach((node) => {
    node.addEventListener('click', () => selectCampaign(node.dataset.id));
  });
}

function renderStatusBar() {
  const c = state.activeCampaign;
  if (!c) return;

  const st = $('#status-state');
  st.textContent = c.status.toUpperCase();
  st.className = `pill pill-${c.status}`;

  const engLabel =
    c.provider === 'auto'
      ? `Auto Failover (${state.health?.llm?.active_provider || 'auto'})`
      : `${c.provider}${c.model ? ` (${c.model})` : ''}`;
  $('#status-engine').textContent = engLabel;
  $('#status-spend').textContent = `$0.00 · ${c.stats.cache_hit_pct}% hit`;
  $('#status-rounds').textContent = `${c.current_round} / ${c.target_rounds}`;
  $('#status-candidates').textContent = String(c.candidates_count || 0);
  $('#status-leader').textContent = c.leader ? c.leader.label : 'Origin';
  $('#status-lift').textContent = c.leader
    ? `Train ${fmtLift(c.leader.train_lift)} · OOS ${fmtLift(c.leader.holdout_lift)}`
    : 'Train — · OOS —';

  // Action buttons
  $('#campaign-controls').style.display = 'flex';
  const running = c.status === 'running';
  const finished = c.current_round >= c.target_rounds && c.candidates.length > 0;
  $('#btn-step-round').disabled = running || finished;
  $('#btn-run-all').disabled = running || finished;
  $('#btn-stop-run').style.display = running ? 'inline-flex' : 'none';
}

function renderActiveTab() {
  if (!state.activeCampaign) {
    renderEmpty();
    return;
  }
  $('#empty-state').style.display = 'none';
  $$('.tab-panel').forEach((p) => (p.style.display = 'none'));
  const target = document.getElementById(`tab-${state.activeTab}`);
  if (target) target.style.display = 'block';

  if (state.activeTab === 'pipeline') renderPipelineTab();
  if (state.activeTab === 'dashboard') renderDashboardTab();
  if (state.activeTab === 'records') loadRecordsTab();
  if (state.activeTab === 'export') loadExportTab();
}

function renderPipelineTab() {
  const c = state.activeCampaign;
  const isRubric = c.eval_mode === 'rubric_judge';
  const errBanner = $('#campaign-error-banner');
  if (c.error_message) {
    errBanner.textContent = `Last Error: ${c.error_message}`;
    errBanner.style.display = 'block';
  } else {
    errBanner.style.display = 'none';
  }

  $('#pipeline-campaign-title').textContent = c.name;
  $('#pipeline-campaign-desc').textContent =
    c.campaign_goal || c.description || 'Iterative prompt optimization campaign';

  const modeBadge = $('#badge-eval-mode');
  modeBadge.textContent = isRubric ? tr('modeRubricJudge') : tr('modeJsonGates');

  const lockBadge = $('#badge-rubric-lock');
  if (isRubric) {
    lockBadge.style.display = 'inline-flex';
    lockBadge.textContent = c.rubric_locked ? tr('rubricFrozen') : tr('rubricUnlocked');
    lockBadge.className = `pill ${c.rubric_locked ? 'pill-neutral' : 'pill-amber'}`;
  } else {
    lockBadge.style.display = 'none';
  }

  $('#badge-train-count').textContent = `Train: ${c.dataset.train} (70%)`;
  $('#badge-holdout-count').textContent = `Holdout OOS: ${c.dataset.holdout} (30%)`;

  const leader = c.leader || c.origin;
  $('#flow-input-stat').textContent = tr('recordsWithTries', {
    total: c.dataset.total,
    tries: c.tries_per_record,
  });
  $('#flow-model-stat').textContent = `${leader ? leader.label : 'Origin'} · ${c.provider}`;
  $('#flow-prompt-preview').textContent = leader ? leader.prompt_text : c.origin_prompt;
  $('#flow-eval-title').textContent = isRubric
    ? tr('binaryRubricJudgeOutput')
    : tr('deterministicGatesOutput');
  $('#flow-eval-sub').textContent = isRubric
    ? `${(c.rubric_criteria || []).length} binary checks · cross-model temp=0 · partial scoring`
    : 'valid_json · schema_match · no_hallucinated_urls · exact/regex';
  $('#flow-output-stat').textContent = leader
    ? `Train ${fmtPct(leader.train_score)} · OOS ${fmtPct(leader.holdout_score)}`
    : tr('readyForRoundZero');

  // Show inline calibration card in rubric_judge mode after Round 0 while unlocked
  const calCard = $('#rubric-calibration-card');
  const showCal =
    isRubric && !c.rubric_locked && c.candidates && c.candidates.length > 0 && c.status !== 'running';
  if (showCal) {
    calCard.style.display = 'block';
    const ta = $('#calibration-rubric-text');
    if (document.activeElement !== ta) {
      ta.value = (c.rubric_criteria || []).join('\n');
    }
  } else {
    calCard.style.display = 'none';
  }

  renderHitCard(
    'train',
    leader?.always_hit || 0,
    leader?.partly_hit || 0,
    leader?.never_hit || 0,
    leader?.train_score
  );
  renderHitCard(
    'holdout',
    leader?.holdout_always_hit || 0,
    leader?.holdout_partly_hit || 0,
    leader?.holdout_never_hit || 0,
    leader?.holdout_score
  );

  // Rounds timeline
  const container = $('#rounds-container');
  if (!c.candidates || c.candidates.length === 0) {
    $('#rounds-subtitle').textContent = tr('notStartedRounds');
    container.innerHTML = `<div class="muted">${escapeHtml(tr('notStartedRounds'))}</div>`;
    return;
  }

  $('#rounds-subtitle').textContent = tr('candidatesEvaluatedSummary', {
    cands: c.candidates.length,
    rounds: c.rounds.length,
  });
  const byRound = new Map();
  for (const cand of c.candidates) {
    if (!byRound.has(cand.round_number)) byRound.set(cand.round_number, []);
    byRound.get(cand.round_number).push(cand);
  }
  const roundMeta = new Map(c.rounds.map((r) => [r.round_number, r]));

  container.innerHTML = [...byRound.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([rNum, cands]) => {
      const rm = roundMeta.get(rNum);
      const servedBadges = (rm?.served_providers || [])
        .map((src) =>
          src === 'cache'
            ? '<span class="pill pill-green" dir="ltr">cache</span>'
            : `<span class="pill pill-provider" dir="ltr">served: ${escapeHtml(src)}</span>`
        )
        .join(' ');
      const roundHeading =
        rNum === 0 ? tr('roundOriginTitle') : tr('roundEvolutionTitle', { n: rNum });
      return `
        <div class="round-block">
          <div class="round-head">
            <strong>${escapeHtml(roundHeading)}</strong>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
              ${servedBadges}
              <span class="pill pill-${rm?.status || 'completed'}">${escapeHtml(rm?.status || 'completed')}</span>
            </div>
          </div>
          ${rm?.optimizer_notes ? `<div class="round-note" dir="auto">${escapeHtml(rm.optimizer_notes)}</div>` : ''}
          <div class="candidate-grid">
            ${cands
              .map((cand) => {
                const deltaBadges = !cand.is_origin
                  ? `<div class="cand-metrics">
                      <span class="badge-delta">
                        <span class="text-green">+${cand.train_fixed || 0} Fixed</span>
                        <span class="text-red">-${cand.train_regressed || 0} Regressed</span>
                        <span class="muted">(Train)</span>
                      </span>
                      ${
                        cand.holdout_score !== null && cand.holdout_score !== undefined
                          ? `<span class="badge-delta">
                              <span class="text-green">+${cand.holdout_fixed || 0}</span>/<span class="text-red">-${cand.holdout_regressed || 0}</span>
                              <span class="muted">(OOS)</span>
                            </span>`
                          : ''
                      }
                    </div>`
                  : '';
                const rubricPassLine =
                  isRubric && cand.all_passed_rate !== null && cand.all_passed_rate !== undefined
                    ? `<div class="cand-metrics"><span class="muted">100% Pass: <strong>${fmtPct(cand.all_passed_rate)}</strong>${
                        cand.holdout_all_passed_rate !== null && cand.holdout_all_passed_rate !== undefined
                          ? ` · OOS 100%: <strong>${fmtPct(cand.holdout_all_passed_rate)}</strong>`
                          : ''
                      }</span></div>`
                    : '';
                const shiftBadge = cand.model_shift?.shifted
                  ? `<div class="cand-metrics"><span class="pill pill-shift" dir="ltr" title="Origin: ${escapeHtml(
                      cand.model_shift.originModel
                    )} → Candidate: ${escapeHtml(cand.model_shift.candidateModel)}">${escapeHtml(
                      tr('modelShiftBadge', { model: cand.model_shift.candidateModel })
                    )}</span></div>`
                  : '';
                return `
              <div class="cand-card ${cand.is_leader ? 'leader' : ''}">
                <div class="cand-top">
                  <strong>${escapeHtml(cand.label)}</strong>
                  <div>
                    ${cand.is_origin ? '<span class="pill pill-neutral">Origin</span>' : ''}
                    ${cand.is_leader ? '<span class="pill pill-leader">Leader</span>' : ''}
                  </div>
                </div>
                <div class="cand-metrics" dir="ltr">
                  <span>${isRubric ? 'Train Mean' : 'Train'}: <strong>${fmtPct(cand.train_score)}</strong> (${fmtLift(cand.train_lift)})</span>
                  <span>OOS: <strong>${fmtPct(cand.holdout_score)}</strong></span>
                </div>
                ${rubricPassLine}
                ${deltaBadges}
                ${shiftBadge}
                <div class="cand-metrics" dir="ltr">
                  <span class="text-green">● ${cand.always_hit}</span>
                  <span class="text-amber">● ${cand.partly_hit}</span>
                  <span class="text-red">● ${cand.never_hit}</span>
                </div>
                <div class="cand-prompt" dir="auto">${escapeHtml(cand.prompt_text)}</div>
              </div>`;
              })
              .join('')}
          </div>
        </div>`;
    })
    .join('');
}

function renderHitCard(prefix, always, partly, never, score) {
  const total = always + partly + never;
  const bar = $(`#${prefix}-hit-bar`);
  if (total === 0) {
    bar.innerHTML = '';
  } else {
    bar.innerHTML = `
      <div class="hit-seg-green" style="width:${(always / total) * 100}%"></div>
      <div class="hit-seg-amber" style="width:${(partly / total) * 100}%"></div>
      <div class="hit-seg-red" style="width:${(never / total) * 100}%"></div>
    `;
  }
  $(`#${prefix}-always`).textContent = String(always);
  $(`#${prefix}-partly`).textContent = String(partly);
  $(`#${prefix}-never`).textContent = String(never);
  $(`#${prefix}-score-pill`).textContent = fmtPct(score);
}

function renderDashboardTab() {
  const c = state.activeCampaign;
  renderLiftChart(c);
  renderGateBars(c.gate_breakdown || {});

  const tbody = $('#leaderboard-body');
  if (!c.candidates || c.candidates.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" class="muted">No evaluated candidates yet.</td></tr>';
  } else {
    tbody.innerHTML = c.candidates
      .map(
        (cand) => `
      <tr>
        <td><strong>${escapeHtml(cand.label)}</strong> ${cand.is_leader ? '<span class="pill pill-leader">Leader</span>' : ''}</td>
        <td>R${cand.round_number}</td>
        <td>${fmtPct(cand.train_score)}</td>
        <td class="${cand.train_lift > 0 ? 'text-green' : ''}">${fmtLift(cand.train_lift)}</td>
        <td>${fmtPct(cand.holdout_score)}</td>
        <td class="${cand.holdout_lift > 0 ? 'text-green' : ''}">${fmtLift(cand.holdout_lift)}</td>
        <td><span class="text-green">${cand.always_hit}</span> / <span class="text-amber">${cand.partly_hit}</span> / <span class="text-red">${cand.never_hit}</span></td>
        <td class="muted">${escapeHtml(cand.rationale || '—')}</td>
      </tr>`
      )
      .join('');
  }

  const notes = $('#notes-log');
  if (!c.rounds || c.rounds.length === 0) {
    notes.innerHTML = '<div class="muted">Run optimization rounds to view optimizer notes.</div>';
  } else {
    notes.innerHTML = c.rounds
      .map(
        (r) => `
      <div class="note-entry">
        <strong>Round ${r.round_number}:</strong> ${escapeHtml(r.optimizer_notes || 'Completed')}
      </div>`
      )
      .join('');
  }
}

function renderLiftChart(c) {
  const el = $('#lift-chart');
  const rounds = (c.rounds || []).filter((r) => r.leader_train_score !== null);
  if (rounds.length === 0) {
    el.innerHTML = '<div class="muted" style="padding:20px 0;">Run Round 0+ to populate round-by-round lift chart.</div>';
    return;
  }

  const W = 480;
  const H = 210;
  const pad = { l: 42, r: 20, t: 20, b: 34 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;

  const xAt = (i) =>
    rounds.length === 1 ? pad.l + plotW / 2 : pad.l + (i / (rounds.length - 1)) * plotW;
  const yAt = (pct) => pad.t + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const trainPts = rounds.map((r, i) => `${xAt(i)},${yAt(r.leader_train_score)}`).join(' ');
  const oosPts = rounds
    .map((r, i) => `${xAt(i)},${yAt(r.leader_holdout_score ?? r.leader_train_score)}`)
    .join(' ');

  const gridLines = [0, 25, 50, 75, 100]
    .map((v) => {
      const y = yAt(v);
      return `<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="#2a3245" stroke-dasharray="3,3"/>
              <text x="${pad.l - 8}" y="${y + 4}" text-anchor="end" fill="#94a0b8" font-size="10">${v}%</text>`;
    })
    .join('');

  const xLabels = rounds
    .map((r, i) => `<text x="${xAt(i)}" y="${H - 10}" text-anchor="middle" fill="#94a0b8" font-size="10">R${r.round_number}</text>`)
    .join('');

  const dots = rounds
    .map((r, i) => {
      const x = xAt(i);
      const yt = yAt(r.leader_train_score);
      const yh = yAt(r.leader_holdout_score ?? r.leader_train_score);
      return `
        <circle cx="${x}" cy="${yt}" r="4.5" fill="#6366f1"/>
        <circle cx="${x}" cy="${yh}" r="4.5" fill="#22c55e"/>
      `;
    })
    .join('');

  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;">
      ${gridLines}
      <polyline fill="none" stroke="#6366f1" stroke-width="2.5" points="${trainPts}" />
      <polyline fill="none" stroke="#22c55e" stroke-width="2.5" points="${oosPts}" />
      ${dots}
      ${xLabels}
    </svg>
    <div class="hit-legend" style="margin-top:6px;">
      <div class="hit-stat"><span class="dot" style="background:#6366f1"></span> Train Accuracy</div>
      <div class="hit-stat"><span class="dot dot-green"></span> Unseen Holdout (OOS)</div>
    </div>
  `;
}

function renderGateBars(breakdown) {
  const el = $('#gate-bars');
  const isRubric = state.activeCampaign?.eval_mode === 'rubric_judge';
  $('#gate-card-title').textContent = isRubric ? tr('rubricPassTitle') : tr('gatePassTitle');
  $('#gate-card-sub').textContent = isRubric ? tr('rubricPassSub') : tr('gatePassSub');

  if (isRubric) {
    const entries = Object.entries(breakdown || {});
    if (entries.length === 0) {
      el.innerHTML =
        '<div class="muted">No evaluations yet. Run Round 0+ to measure rubric pass rates.</div>';
      return;
    }
    el.innerHTML = entries
      .map(([criterion, g]) => {
        const cls = g.rate >= 85 ? 'good' : g.rate >= 55 ? 'warn' : 'bad';
        return `
          <div>
            <div class="gate-row-head">
              <span>${escapeHtml(criterion)}</span>
              <strong>${g.passed}/${g.total} (${g.rate}%)</strong>
            </div>
            <div class="gate-track">
              <div class="gate-fill ${cls}" style="width:${g.rate}%"></div>
            </div>
          </div>`;
      })
      .join('');
    return;
  }

  const labels = {
    valid_json: 'valid_json (Strict JSON Parse)',
    schema_match: 'schema_match (Keys, Types & Enums)',
    no_hallucinated_urls: 'no_hallucinated_urls (Verbatim URLs Only)',
    exact_or_regex_match: 'exact_or_regex_match (Expected Fields)',
  };

  const entries = Object.entries(labels);
  const hasAny =
    breakdown && entries.some(([key]) => (breakdown[key]?.total || 0) > 0);
  if (!hasAny) {
    el.innerHTML = '<div class="muted">No evaluations yet. Run Round 0+ to measure deterministic gates.</div>';
    return;
  }

  el.innerHTML = entries
    .map(([key, title]) => {
      const g = breakdown[key] || { passed: 0, total: 0, rate: 0 };
      const cls = g.rate >= 90 ? 'good' : g.rate >= 60 ? 'warn' : 'bad';
      return `
        <div>
          <div class="gate-row-head">
            <span>${title}</span>
            <strong>${g.passed}/${g.total} (${g.rate}%)</strong>
          </div>
          <div class="gate-track">
            <div class="gate-fill ${cls}" style="width:${g.rate}%"></div>
          </div>
        </div>`;
    })
    .join('');
}

async function loadRecordsTab() {
  const c = state.activeCampaign;
  if (!c) return;

  const candSelect = $('#filter-candidate');
  const prevVal = candSelect.value;
  candSelect.innerHTML =
    c.candidates.length > 0
      ? c.candidates
          .map(
            (cand) =>
              `<option value="${cand.id}">${escapeHtml(cand.label)}${cand.is_leader ? ' (Leader)' : ''}</option>`
          )
          .join('')
      : '<option value="">Not evaluated yet</option>';

  if (prevVal && c.candidates.some((x) => String(x.id) === String(prevVal))) {
    candSelect.value = prevVal;
  } else if (c.leader) {
    candSelect.value = String(c.leader.id);
  }

  const params = new URLSearchParams();
  if (candSelect.value) params.set('candidate_id', candSelect.value);
  params.set('split', $('#filter-split').value);
  params.set('status', $('#filter-status').value);

  const data = await api(`/api/campaigns/${c.id}/records?${params.toString()}`);
  const list = $('#records-list');

  if (!data.records || data.records.length === 0) {
    list.innerHTML = `<div class="muted">${escapeHtml(tr('noRecordsMatch'))}</div>`;
    return;
  }

  const isRubric = c.eval_mode === 'rubric_judge';

  list.innerHTML = data.records
    .map((rec) => {
      const statusCls =
        rec.hitStatus === 'always hit'
          ? 'pill-green'
          : rec.hitStatus === 'partly hit'
            ? 'pill-amber'
            : rec.hitStatus === 'never hit'
              ? 'pill-red'
              : 'pill-neutral';

      const try0 = rec.tries?.[0];
      const sources = rec.servedSources && rec.servedSources.length > 0
        ? rec.servedSources
        : try0
          ? [try0.cached ? 'cache' : try0.served_provider || 'unknown']
          : [];
      const genBadges = sources
        .map((src) =>
          src === 'cache'
            ? '<span class="pill pill-green">gen: cache</span>'
            : `<span class="pill pill-provider">gen: ${escapeHtml(src)}${rec.servedModel && src !== 'cache' ? ` · ${escapeHtml(rec.servedModel)}` : ''}</span>`
        )
        .join(' ');
      const judgeBadge =
        isRubric && rec.judgeProvider
          ? `<span class="pill pill-judge">judge: ${escapeHtml(rec.judgeProvider)}${
              rec.judgeModel && rec.judgeProvider !== 'cache' ? ` · ${escapeHtml(rec.judgeModel)}` : ''
            }</span>`
          : '';
      const fracBadge =
        isRubric && rec.totalCriteriaCount > 0
          ? `<span class="pill ${
              rec.passedCriteriaCount === rec.totalCriteriaCount
                ? 'pill-green'
                : rec.passedCriteriaCount > 0
                  ? 'pill-amber'
                  : 'pill-red'
            }">${rec.passedCriteriaCount}/${rec.totalCriteriaCount} (${Math.round(
              (rec.meanScore || 0) * 100
            )}%)</span>`
          : '';
      const recShiftBadge = rec.model_shift?.shifted
        ? `<span class="pill pill-shift" dir="ltr" title="Origin: ${escapeHtml(
            rec.model_shift.originModel
          )}">${escapeHtml(tr('modelShiftBadge', { model: rec.model_shift.candidateModel }))}</span>`
        : '';
      const latencyBadge =
        try0 && !try0.cached ? `<span class="pill pill-neutral" dir="ltr">${try0.latency_ms}ms</span>` : '';

      const ioHtml = isRubric
        ? `<div class="record-io-2">
            <div>
              <div class="io-label">${escapeHtml(tr('inputLabel'))}</div>
              <div class="io-box" dir="auto">${escapeHtml(rec.input)}</div>
            </div>
            <div>
              <div class="io-label">${escapeHtml(tr('modelOutputLabel'))}</div>
              <div class="io-box" dir="auto">${escapeHtml(rec.sampleRawOutput || '(not evaluated yet)')}</div>
            </div>
          </div>`
        : `<div class="record-io">
            <div>
              <div class="io-label">${escapeHtml(tr('inputLabel'))}</div>
              <div class="io-box" dir="auto">${escapeHtml(rec.input)}</div>
            </div>
            <div>
              <div class="io-label">${escapeHtml(tr('expectedLabel'))}</div>
              <div class="io-box" dir="ltr">${escapeHtml(JSON.stringify(rec.expected, null, 2))}</div>
            </div>
            <div>
              <div class="io-label">${escapeHtml(tr('actualOutputLabel'))}</div>
              <div class="io-box" dir="ltr">${escapeHtml(rec.sampleRawOutput || '(not evaluated yet)')}</div>
            </div>
          </div>`;

      const rubricHtml =
        isRubric && rec.rubricResults && rec.rubricResults.length > 0
          ? `<div class="rubric-breakdown">${rec.rubricResults
              .map(
                (item) => `
              <div class="rubric-row ${item.pass ? 'pass' : 'fail'}">
                <span class="rubric-icon">${item.pass ? '✓' : '✗'}</span>
                <div>
                  <div dir="auto"><strong>${escapeHtml(item.criterion)}</strong></div>
                  <div class="rubric-reason" dir="auto">${escapeHtml(item.reason || '')}</div>
                </div>
              </div>`
              )
              .join('')}</div>`
          : '';

      return `
        <div class="record-card">
          <div class="record-head">
            <div>
              <strong dir="ltr">${escapeHtml(rec.record_id)}</strong>
              <span class="pill ${rec.split === 'train' ? 'pill-train' : 'pill-holdout'}">${rec.split.toUpperCase()}</span>
              <span class="pill ${statusCls}">${escapeHtml(rec.hitStatus)}</span>
              ${fracBadge} ${genBadges} ${judgeBadge} ${recShiftBadge} ${latencyBadge}
            </div>
            <span class="muted">${
              rec.tries && rec.tries.length > 0
                ? escapeHtml(
                    tr('triesPassed', {
                      passed: rec.tries.filter((t) => t.passed).length,
                      total: rec.tries.length,
                    })
                  )
                : 'pending'
            }</span>
          </div>

          ${ioHtml}
          ${rubricHtml}

          ${
            !isRubric && rec.diff && rec.diff.length > 0
              ? `<div class="diff-list">${rec.diff
                  .map(
                    (d) =>
                      `<span class="diff-chip ${d.match ? 'ok' : 'fail'}">${escapeHtml(d.field)}: ${
                        d.match
                          ? '✓'
                          : `exp ${escapeHtml(JSON.stringify(d.expected))} ≠ got ${escapeHtml(JSON.stringify(d.actual))}`
                      }</span>`
                  )
                  .join('')}</div>`
              : ''
          }

          ${
            !isRubric && rec.failureReasons && rec.failureReasons.length > 0
              ? `<div class="failure-box"><strong>Failure Reasons:</strong> ${escapeHtml(rec.failureReasons.join(' | '))}</div>`
              : ''
          }
        </div>`;
    })
    .join('');
}

async function loadExportTab() {
  const c = state.activeCampaign;
  if (!c) return;
  state.exportData = await api(`/api/campaigns/${c.id}/export`);
  $('#export-leader-badge').textContent = state.exportData.leader_label;
  $('#export-leader-text').textContent = state.exportData.leader_prompt;
  $('#export-origin-text').textContent = state.exportData.origin_prompt;
  $('#export-lift-summary').textContent = tr('liftSummaryLine', {
    train: fmtLift(state.exportData.metrics.train_lift),
    oos: fmtLift(state.exportData.metrics.holdout_lift),
  });
  const provBadge = $('#export-provider-badge');
  if (provBadge) {
    provBadge.textContent = `${state.exportData.provider || 'auto'} / ${state.exportData.model || ''}`;
  }
  renderExportView();
  renderExportSnippet();
}

function renderExportView() {
  if (!state.exportData) return;
  const isDiff = state.exportView === 'diff';
  $('#export-diff-view').style.display = isDiff ? 'block' : 'none';
  $('#export-side-view').style.display = isDiff ? 'none' : 'grid';
  if (isDiff) {
    $('#export-visual-diff').innerHTML = renderVisualDiffHtml(
      state.exportData.origin_prompt || '',
      state.exportData.leader_prompt || ''
    );
  }
}

function renderVisualDiffHtml(originText, leaderText) {
  if (originText === leaderText) {
    return `<div class="diff-line diff-line-ctx" dir="auto">  ${escapeHtml(tr('leaderIdenticalToOrigin'))}</div>` +
      originText
        .split(/\r?\n/)
        .map((l) => `<div class="diff-line diff-line-ctx" dir="auto">  ${escapeHtml(l)}</div>`)
        .join('');
  }

  const aLines = originText.split(/\r?\n/);
  const bLines = leaderText.split(/\r?\n/);
  const lineOps = computeLcsDiff(aLines, bLines);

  // If both prompts are single-line strings, also show fine-grained word-level diff
  if (aLines.length === 1 && bLines.length === 1) {
    const aWords = originText.split(/(\s+)/);
    const bWords = leaderText.split(/(\s+)/);
    const wordOps = computeLcsDiff(aWords, bWords);
    const inlineHtml = wordOps
      .map((op) => {
        const safe = escapeHtml(op.val);
        if (op.type === 'add') return `<span class="diff-seg-add">${safe}</span>`;
        if (op.type === 'del') return `<span class="diff-seg-del">${safe}</span>`;
        return safe;
      })
      .join('');
    return `<div class="diff-line">${inlineHtml}</div>`;
  }

  return lineOps
    .map((op) => {
      if (op.type === 'add') {
        return `<div class="diff-line diff-line-add">+ ${escapeHtml(op.val)}</div>`;
      }
      if (op.type === 'del') {
        return `<div class="diff-line diff-line-del">- ${escapeHtml(op.val)}</div>`;
      }
      return `<div class="diff-line diff-line-ctx">  ${escapeHtml(op.val)}</div>`;
    })
    .join('');
}

function computeLcsDiff(a, b) {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'ctx', val: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', val: a[i] });
      i++;
    } else {
      ops.push({ type: 'add', val: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ type: 'del', val: a[i++] });
  while (j < m) ops.push({ type: 'add', val: b[j++] });
  return ops;
}

function renderExportSnippet() {
  if (!state.exportData) return;
  $('#export-snippet-code').textContent =
    state.exportData.snippets[state.activeSnippet] || '';
}

init();
