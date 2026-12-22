'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  clampText,
  clampList,
  wholeNonNeg,
  normalizeProjectSlug,
  atomicWriteJson,
  withFileLock,
  createDefaultRunner,
} = require('./runtime');

const MASTER_AGENTS = ['orchestrator', 'research', 'build', 'network', 'operations', 'health'];
const SPECIALIST_AGENTS = ['research', 'build', 'network', 'operations', 'health'];

const STATE_LIMITS = {
  worldviewMaxChars: 500,
  activeHypothesesMax: 5,
  recentLessonsMax: 8,
  openTensionsMax: 5,
  itemMaxChars: 180,
  maxCouncilThreads: 100,
  projectFocusMaxChars: 220,
  projectHypothesesMax: 3,
  projectLessonsMax: 4,
  projectTensionsMax: 3,
};

const DEFAULT_META = {
  orchestrator: { label: 'Orchestrator', persona: 'Chief of Staff & Macro Synthesizer' },
  research: { label: 'Research Specialist', persona: 'Frontier Epistemologist & Evidence Synthesizer' },
  build: { label: 'Build Specialist', persona: 'Principal Systems Architect & Maker' },
  network: { label: 'Network Specialist', persona: 'Strategy, Partnerships & Positioning Lead' },
  operations: { label: 'Operations Specialist', persona: 'Unit-Economics, Risk & Systems Operator' },
  health: { label: 'Health Specialist', persona: 'Performance Physiology & Recovery Coach' },
};

const DOMAIN_KEYWORDS = {
  research: [
    /\b(research|paper|arxiv|pubmed|evidence|study|literature|benchmark|competitor|market|teardown|hypothesis|deep[- ]?tech|physics|battery|silicon|energy|science|report|primary source|verify|compare)\b/i,
  ],
  build: [
    /\b(build|code|architecture|architect|api|backend|frontend|pwa|app|ui|ux|deploy|systemd|daemon|database|schema|refactor|debug|test|latency|infra|server|script|repo|github|mcp|hardware|firmware|prototype)\b/i,
  ],
  network: [
    /\b(network|outreach|linkedin|email|cold|warm intro|founder|vc|investor|hiring|job|career|recruiter|partner|partnership|pitch|positioning|story|customer|interview|sales|reply|contact|mentor)\b/i,
  ],
  operations: [
    /\b(operations|ops|finance|budget|cost|margin|pricing|revenue|tax|invoice|legal|contract|nda|sow|compliance|vendor|supplier|fulfillment|shipping|unit economics|cash|roi|risk|downside|document)\b/i,
  ],
  health: [
    /\b(health|knee|gym|workout|strength|diet|meal|protein|nutrition|circadian|longevity|medicine|biomarker|lab|vo2|cardio|posture|physio|recovery|fatigue|supplement|doctor|medical|wearable|steps)\b/i,
  ],
};

function getDataRoot(dataDir) {
  return path.resolve(dataDir || process.env.CIVILIZATION_DATA_DIR || path.join(process.cwd(), '.civilization'));
}

function getStateDir(opts = {}) {
  return opts.stateDir || process.env.CIVILIZATION_STATE_DIR || path.join(getDataRoot(opts.dataDir), 'state');
}

function getProjectsOverlayDir(opts = {}) {
  return opts.projectsDir || process.env.CIVILIZATION_PROJECTS_DIR || path.join(getDataRoot(opts.dataDir), 'projects');
}

function normalizeAgentId(agentId) {
  const raw = String(agentId || '').trim().toLowerCase().replace(/^app-/, '').split(':')[0];
  if (!raw || raw === 'memory' || raw === 'personal' || raw === 'main') return 'orchestrator';
  if (raw === 'governance' || raw === 'ops' || raw === 'finance' || raw === 'legal' || raw === 'growth') return 'operations';
  if (MASTER_AGENTS.includes(raw)) return raw;
  return 'orchestrator';
}

function defaultState(agentId) {
  const id = normalizeAgentId(agentId);
  const meta = DEFAULT_META[id] || DEFAULT_META.orchestrator;
  const now = new Date().toISOString();
  return {
    agent: id,
    label: meta.label,
    persona: meta.persona,
    worldview: '',
    active_hypotheses: [],
    recent_lessons: [],
    open_tensions: [],
    last_reflection_at: null,
    updated_at: now,
    stats: {
      runs: 0,
      swarms_spawned: 0,
      civilizations_spawned: 0,
      solver_swarms_spawned: 0,
      council_debates: 0,
      tokens_saved_shortcircuits: 0,
    },
  };
}

function sanitizeState(agentId, raw) {
  const base = defaultState(agentId);
  const src = raw && typeof raw === 'object' ? raw : {};
  const statsSrc = src.stats && typeof src.stats === 'object' ? src.stats : {};
  return {
    agent: base.agent,
    label: clampText(src.label || base.label, 80) || base.label,
    persona: clampText(src.persona || base.persona, 120) || base.persona,
    worldview: clampText(src.worldview || '', STATE_LIMITS.worldviewMaxChars),
    active_hypotheses: clampList(src.active_hypotheses, STATE_LIMITS.activeHypothesesMax, STATE_LIMITS.itemMaxChars),
    recent_lessons: clampList(src.recent_lessons, STATE_LIMITS.recentLessonsMax, STATE_LIMITS.itemMaxChars),
    open_tensions: clampList(src.open_tensions, STATE_LIMITS.openTensionsMax, STATE_LIMITS.itemMaxChars),
    last_reflection_at: src.last_reflection_at ? String(src.last_reflection_at) : null,
    updated_at: src.updated_at ? String(src.updated_at) : base.updated_at,
    stats: {
      runs: wholeNonNeg(statsSrc.runs, 0),
      swarms_spawned: wholeNonNeg(statsSrc.swarms_spawned, 0),
      civilizations_spawned: wholeNonNeg(statsSrc.civilizations_spawned, 0),
      solver_swarms_spawned: wholeNonNeg(statsSrc.solver_swarms_spawned, 0),
      council_debates: wholeNonNeg(statsSrc.council_debates, 0),
      tokens_saved_shortcircuits: wholeNonNeg(statsSrc.tokens_saved_shortcircuits, 0),
    },
  };
}

function stateFilePath(agentId, opts = {}) {
  return path.join(getStateDir(opts), `${normalizeAgentId(agentId)}.json`);
}

function loadAgentState(agentId, opts = {}) {
  const { strict = false } = opts;
  const id = normalizeAgentId(agentId);
  const filePath = stateFilePath(id, opts);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const sanitized = sanitizeState(id, raw);
    return { ...raw, ...sanitized, stats: { ...raw?.stats, ...sanitized.stats } };
  } catch (error) {
    if (strict && error.code !== 'ENOENT') throw error;
    return defaultState(id);
  }
}

function loadAllAgentStates(opts = {}) {
  const out = {};
  for (const id of MASTER_AGENTS) {
    out[id] = loadAgentState(id, opts);
  }
  return out;
}

function withAgentStateLock(agentId, fn, opts = {}) {
  return withFileLock(stateFilePath(agentId, opts), fn);
}

function applyStatePatch(agentId, current, patch) {
  const next = { ...current, stats: { ...current.stats } };
  if (patch.label !== undefined) next.label = patch.label;
  if (patch.persona !== undefined) next.persona = patch.persona;
  if (patch.worldview !== undefined) next.worldview = patch.worldview;
  if (patch.active_hypotheses !== undefined) next.active_hypotheses = patch.active_hypotheses;
  if (patch.recent_lessons !== undefined) next.recent_lessons = patch.recent_lessons;
  if (patch.open_tensions !== undefined) next.open_tensions = patch.open_tensions;
  if (patch.last_reflection_at !== undefined) next.last_reflection_at = patch.last_reflection_at;

  if (patch.stats && typeof patch.stats === 'object') {
    for (const key of Object.keys(next.stats)) {
      if (patch.stats[key] !== undefined) next.stats[key] = patch.stats[key];
    }
  }
  if (patch.incrementStats && typeof patch.incrementStats === 'object') {
    for (const [key, delta] of Object.entries(patch.incrementStats)) {
      if (Object.hasOwn(next.stats, key)) {
        next.stats[key] = wholeNonNeg(next.stats[key] + wholeNonNeg(delta, 0), next.stats[key]);
      }
    }
  }

  next.updated_at = patch.updated_at || new Date().toISOString();
  const sanitized = sanitizeState(agentId, next);
  return { ...current, ...sanitized, stats: { ...current.stats, ...sanitized.stats } };
}

function updateAgentState(agentId, patch = {}, opts = {}) {
  const id = normalizeAgentId(agentId);
  return withAgentStateLock(id, () => {
    const current = loadAgentState(id, { ...opts, strict: true });
    const changes = typeof patch === 'function' ? patch(current) : patch;
    if (!changes) return null;
    const updated = applyStatePatch(id, current, changes);
    atomicWriteJson(stateFilePath(id, opts), updated);
    return updated;
  }, opts);
}

function incrementAgentStat(agentId, statKey, delta = 1, opts = {}) {
  return updateAgentState(agentId, { incrementStats: { [statKey]: delta } }, opts);
}

/**
 * Timestamp-free citizen snippet so KV-cache static prefixes stay byte-identical across turns.
 */
function formatStateSnippet(agentId, opts = {}) {
  const limit = Math.max(80, Math.round(Number(opts.maxChars) || 420));
  const state = loadAgentState(agentId, opts);
  const parts = [`Citizen State (${state.label}):`];
  if (state.worldview) parts.push(`Worldview: ${state.worldview}`);
  if (state.active_hypotheses.length) parts.push(`Hypotheses: ${state.active_hypotheses.slice(0, 2).join('; ')}`);
  if (state.recent_lessons.length) parts.push(`Lessons: ${state.recent_lessons.slice(0, 2).join('; ')}`);
  if (state.open_tensions.length) parts.push(`Tensions: ${state.open_tensions.slice(0, 2).join('; ')}`);

  let out = '';
  for (const part of parts) {
    const candidate = out ? `${out}\n${part}` : part;
    if (candidate.length <= limit) {
      out = candidate;
    } else {
      const remaining = limit - (out ? out.length + 1 : 0);
      if (remaining >= 24) {
        const clipped = clampText(part, remaining);
        out = out ? `${out}\n${clipped}` : clipped;
      }
      break;
    }
  }
  return out.slice(0, limit).trim();
}

// ---- Tier-2 Project Memory Overlays ----
function projectOverlayFilePath(slug, opts = {}) {
  const norm = normalizeProjectSlug(slug);
  if (!norm) return '';
  return path.join(getProjectsOverlayDir(opts), `${norm}.json`);
}

function sanitizeProjectAgentEntry(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    focus: clampText(src.focus || '', STATE_LIMITS.projectFocusMaxChars),
    hypotheses: clampList(src.hypotheses, STATE_LIMITS.projectHypothesesMax, STATE_LIMITS.itemMaxChars),
    lessons: clampList(src.lessons, STATE_LIMITS.projectLessonsMax, STATE_LIMITS.itemMaxChars),
    tensions: clampList(src.tensions, STATE_LIMITS.projectTensionsMax, STATE_LIMITS.itemMaxChars),
  };
}

function sanitizeProjectOverlay(slug, raw) {
  const norm = normalizeProjectSlug(slug);
  const src = raw && typeof raw === 'object' ? raw : {};
  const agentsSrc = src.agents && typeof src.agents === 'object' ? src.agents : {};
  const agents = {};
  for (const [key, entry] of Object.entries(agentsSrc)) {
    const id = normalizeAgentId(key);
    const clean = sanitizeProjectAgentEntry(entry);
    if (clean.focus || clean.hypotheses.length || clean.lessons.length || clean.tensions.length) {
      agents[id] = clean;
    }
  }
  return {
    project: norm,
    updated_at: src.updated_at ? String(src.updated_at) : new Date().toISOString(),
    agents,
  };
}

function loadProjectOverlay(slug, opts = {}) {
  const filePath = projectOverlayFilePath(slug, opts);
  if (!filePath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return sanitizeProjectOverlay(slug, raw);
  } catch {
    return null;
  }
}

function updateProjectOverlay(slug, agentId, patch = {}, opts = {}) {
  const norm = normalizeProjectSlug(slug);
  if (!norm) throw new Error('Valid project slug is required');
  const id = normalizeAgentId(agentId);
  const filePath = projectOverlayFilePath(norm, opts);

  return withFileLock(filePath, () => {
    const current = loadProjectOverlay(norm, opts) || {
      project: norm,
      updated_at: new Date().toISOString(),
      agents: {},
    };
    const existing = current.agents[id] || sanitizeProjectAgentEntry({});
    const nextEntry = { ...existing };

    if (patch.focus !== undefined) nextEntry.focus = patch.focus;
    if (patch.hypotheses !== undefined) nextEntry.hypotheses = patch.hypotheses;
    if (patch.lessons !== undefined) nextEntry.lessons = patch.lessons;
    if (patch.tensions !== undefined) nextEntry.tensions = patch.tensions;
    if (patch.addHypothesis) nextEntry.hypotheses = [patch.addHypothesis, ...existing.hypotheses];
    if (patch.addLesson) nextEntry.lessons = [patch.addLesson, ...existing.lessons];
    if (patch.addTension) nextEntry.tensions = [patch.addTension, ...existing.tensions];

    const sanitized = sanitizeProjectOverlay(norm, {
      project: norm,
      updated_at: patch.updated_at || new Date().toISOString(),
      agents: {
        ...current.agents,
        [id]: sanitizeProjectAgentEntry(nextEntry),
      },
    });
    atomicWriteJson(filePath, sanitized);
    return sanitized;
  });
}

function formatProjectOverlaySnippet(slug, agentId, opts = {}) {
  const overlay = loadProjectOverlay(slug, opts);
  if (!overlay || !overlay.agents || Object.keys(overlay.agents).length === 0) return '';
  const limit = Math.max(80, Math.round(Number(opts.maxChars) || 260));
  const id = normalizeAgentId(agentId);
  const own = overlay.agents[id];
  const parts = [`Project Overlay (${overlay.project}):`];

  if (own) {
    const ownBits = [];
    if (own.focus) ownBits.push(`Focus: ${own.focus}`);
    if (own.hypotheses.length) ownBits.push(`Hyp: ${own.hypotheses[0]}`);
    if (own.lessons.length) ownBits.push(`Lesson: ${own.lessons[0]}`);
    if (own.tensions.length) ownBits.push(`Tension: ${own.tensions[0]}`);
    if (ownBits.length) parts.push(`${id}: ${ownBits.join(' | ')}`);
  }

  const peerLines = [];
  for (const [peerId, entry] of Object.entries(overlay.agents)) {
    if (peerId === id || !entry) continue;
    const stance = entry.focus || entry.hypotheses[0] || entry.lessons[0] || entry.tensions[0] || '';
    if (stance) peerLines.push(`${peerId}: ${clampText(stance, 70)}`);
  }
  if (peerLines.length) parts.push(`Peers: ${peerLines.join('; ')}`);
  if (parts.length <= 1) return '';

  let out = '';
  for (const part of parts) {
    const candidate = out ? `${out}\n${part}` : part;
    if (candidate.length <= limit) {
      out = candidate;
    } else {
      const remaining = limit - (out ? out.length + 1 : 0);
      if (remaining >= 20) {
        const clipped = clampText(part, remaining);
        out = out ? `${out}\n${clipped}` : clipped;
      }
      break;
    }
  }
  return out.slice(0, limit).trim();
}

function scoreDomains(text) {
  const t = String(text || '');
  const scores = {};
  for (const agent of SPECIALIST_AGENTS) {
    let score = 0;
    for (const rx of DOMAIN_KEYWORDS[agent]) {
      const globalRx = new RegExp(rx.source, 'gi');
      const matches = t.match(globalRx);
      if (matches) score += matches.length;
    }
    scores[agent] = score;
  }
  return scores;
}

function classifyEventAgents(event) {
  const explicit = String(event?.function || event?.tag || '').trim().toLowerCase();
  if (explicit && MASTER_AGENTS.includes(explicit)) return [explicit];

  const blob = [
    event?.project,
    event?.domain,
    event?.outcome,
    event?.next,
    Array.isArray(event?.files) ? event.files.join(' ') : '',
  ].filter(Boolean).join(' ');

  const scores = scoreDomains(blob);
  const maxScore = Math.max(0, ...Object.values(scores));
  if (maxScore === 0) return ['orchestrator'];

  const threshold = Math.max(1, Math.ceil(maxScore / 2));
  const hits = SPECIALIST_AGENTS.filter(a => scores[a] >= threshold);
  if (hits.length >= 2) hits.push('orchestrator');
  return [...new Set(hits)];
}

function eventTimestampMs(ev) {
  const raw = ev?.timestamp || ev?.at || ev?.created_at || ev?.ts;
  const ms = Date.parse(raw || '');
  return Number.isFinite(ms) ? ms : 0;
}

function findRecurringOverlayLessons(agentId, opts = {}) {
  const id = normalizeAgentId(agentId);
  const dir = getProjectsOverlayDir(opts);
  if (!fs.existsSync(dir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  } catch {
    return [];
  }
  const counts = new Map();
  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const slug = normalizeProjectSlug(raw?.project || path.basename(file, '.json'));
      const entry = raw?.agents?.[id];
      if (!entry || !Array.isArray(entry.lessons)) continue;
      for (const lesson of entry.lessons) {
        const clean = clampText(lesson, STATE_LIMITS.itemMaxChars);
        if (!clean) continue;
        const normKey = clean.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (!normKey) continue;
        if (!counts.has(normKey)) counts.set(normKey, { text: clean, projects: new Set() });
        counts.get(normKey).projects.add(slug);
      }
    } catch {}
  }
  const recurring = [];
  for (const { text, projects } of counts.values()) {
    if (projects.size >= 2) recurring.push(text);
  }
  return recurring;
}

function readEventsFile(eventsFile) {
  if (!eventsFile || !fs.existsSync(eventsFile)) return [];
  try {
    const raw = fs.readFileSync(eventsFile, 'utf8');
    return raw.split(/\r?\n/).filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

async function reflect({
  agentId = 'all',
  dryRun = false,
  runner = null,
  events = null,
  eventsFile = process.env.CIVILIZATION_EVENTS_FILE,
  demo = false,
  ...opts
} = {}) {
  process.env.ALLOW_METERED_API = '0';
  const targets = agentId === 'all' ? MASTER_AGENTS : [normalizeAgentId(agentId)];
  const allEvents = Array.isArray(events) ? events : readEventsFile(eventsFile);
  const execFn = typeof runner === 'function' ? runner : createDefaultRunner({ demo });
  const nowIso = new Date().toISOString();
  const defaultSinceMs = Date.now() - 24 * 60 * 60 * 1000;
  const results = [];
  let reflected = 0;
  let skipped = 0;

  for (const id of targets) {
    const state = loadAgentState(id, opts);
    const sinceMs = state.last_reflection_at ? Date.parse(state.last_reflection_at) : defaultSinceMs;
    const cutoff = Number.isFinite(sinceMs) ? sinceMs : defaultSinceMs;

    const domainEvents = allEvents.filter(ev => {
      const ts = eventTimestampMs(ev);
      if (ts <= cutoff) return false;
      return classifyEventAgents(ev).includes(id);
    });

    const existingKeys = new Set(state.recent_lessons.map(l => l.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()));
    const recurringOverlayLessons = findRecurringOverlayLessons(id, opts).filter(l => {
      const k = l.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      return k && !existingKeys.has(k);
    });

    if (domainEvents.length === 0) {
      if (recurringOverlayLessons.length > 0 && !dryRun) {
        updateAgentState(id, current => ({
          recent_lessons: JSON.stringify(current.recent_lessons) === JSON.stringify(state.recent_lessons)
            ? [...recurringOverlayLessons, ...current.recent_lessons]
            : [...current.recent_lessons, ...recurringOverlayLessons],
        }), opts);
        results.push({
          agent: id,
          status: 'promoted_overlay_lessons',
          eventsCount: 0,
          promotedLessons: recurringOverlayLessons,
          tokensSpent: false,
        });
        continue;
      }
      skipped += 1;
      results.push({
        agent: id,
        status: 'skipped_idle',
        eventsCount: 0,
        promotedLessons: recurringOverlayLessons,
        tokensSpent: false,
      });
      continue;
    }

    if (dryRun) {
      results.push({
        agent: id,
        status: 'would_reflect',
        eventsCount: domainEvents.length,
        promotedLessons: recurringOverlayLessons,
        tokensSpent: false,
      });
      continue;
    }

    const digest = domainEvents
      .slice(-15)
      .map(ev => `- [${String(ev.project || 'workspace')}] ${clampText(ev.outcome || ev.summary || '', 140)}`)
      .join('\n')
      .slice(0, 2000);

    const prompt = [
      `Nightly reflection for ${state.label} (${state.persona}).`,
      `Current worldview: ${state.worldview}`,
      `Current hypotheses: ${state.active_hypotheses.join(' | ')}`,
      `Current lessons: ${state.recent_lessons.join(' | ')}`,
      `Current tensions: ${state.open_tensions.join(' | ')}`,
      recurringOverlayLessons.length ? `Recurring cross-project lessons: ${recurringOverlayLessons.join(' | ')}` : '',
      `New domain events (${domainEvents.length}):\n${digest}`,
      'Return strict JSON with keys worldview (<=500 chars), active_hypotheses (max 5 strings), recent_lessons (max 8 strings), open_tensions (max 5 strings). Zero emojis, whole numbers only.',
    ].filter(Boolean).join('\n\n');

    const raw = await execFn(prompt, {
      system: `You are distilling nightly memory for ${state.label}. Return valid JSON only. Zero emojis.`,
      maxTokens: 420,
      agent: id,
      kind: 'reflection',
    });

    const patch = { last_reflection_at: nowIso };
    const jsonMatch = String(raw || '').match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]);
        if (parsed.worldview) patch.worldview = parsed.worldview;
        if (Array.isArray(parsed.active_hypotheses)) patch.active_hypotheses = parsed.active_hypotheses;
        if (Array.isArray(parsed.recent_lessons)) patch.recent_lessons = parsed.recent_lessons;
        if (Array.isArray(parsed.open_tensions)) patch.open_tensions = parsed.open_tensions;
      } catch {}
    }
    if (recurringOverlayLessons.length > 0) {
      const baseLessons = Array.isArray(patch.recent_lessons) ? patch.recent_lessons : state.recent_lessons;
      patch.recent_lessons = [...recurringOverlayLessons, ...baseLessons];
    }

    const committed = updateAgentState(id, current => {
      const inputs = ['label', 'persona', 'worldview', 'active_hypotheses',
        'recent_lessons', 'open_tensions', 'last_reflection_at'];
      return inputs.every(key => JSON.stringify(current[key]) === JSON.stringify(state[key]))
        ? patch : null;
    }, opts);

    if (!committed) {
      skipped += 1;
      results.push({ agent: id, status: 'skipped_stale', eventsCount: domainEvents.length, tokensSpent: true });
      continue;
    }
    reflected += 1;
    results.push({
      agent: id,
      status: 'reflected',
      eventsCount: domainEvents.length,
      promotedLessons: recurringOverlayLessons,
      tokensSpent: true,
    });
  }

  return { ok: true, dryRun: Boolean(dryRun), reflected, skipped, results };
}

module.exports = {
  MASTER_AGENTS,
  SPECIALIST_AGENTS,
  STATE_LIMITS,
  DEFAULT_META,
  getDataRoot,
  getStateDir,
  getProjectsOverlayDir,
  normalizeAgentId,
  defaultState,
  sanitizeState,
  stateFilePath,
  loadAgentState,
  loadAllAgentStates,
  withAgentStateLock,
  applyStatePatch,
  updateAgentState,
  incrementAgentStat,
  formatStateSnippet,
  loadProjectOverlay,
  updateProjectOverlay,
  formatProjectOverlaySnippet,
  scoreDomains,
  classifyEventAgents,
  findRecurringOverlayLessons,
  reflect,
};
