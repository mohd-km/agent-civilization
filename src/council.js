'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  stripEmojis,
  clampText,
  normalizeProjectSlug,
  civilizationError,
  atomicWriteJson,
  withFileLock,
  preserveCorruptFile,
  createDefaultRunner,
} = require('./runtime');
const {
  SPECIALIST_AGENTS,
  STATE_LIMITS,
  getDataRoot,
  normalizeAgentId,
  loadAgentState,
  incrementAgentStat,
  formatStateSnippet,
  updateProjectOverlay,
  formatProjectOverlaySnippet,
  scoreDomains,
} = require('./citizens');

const APPROVAL_BOUNDARY = 'Approval boundary: think, critique, and synthesize freely, but never execute outward sends, payments, bookings, filings, signatures, or irreversible actions.';

const EXPLICIT_AGENT_ALIASES = {
  research: 'research',
  build: 'build',
  network: 'network',
  operations: 'operations',
  ops: 'operations',
  finance: 'operations',
  legal: 'operations',
  governance: 'operations',
  health: 'health',
  orchestrator: 'orchestrator',
  memory: 'orchestrator',
};

function getCouncilThreadsFile(opts = {}) {
  return opts.councilThreadsFile || process.env.CIVILIZATION_COUNCIL_THREADS_FILE ||
    path.join(getDataRoot(opts.dataDir), 'council-threads.json');
}

function getCouncilHistoryFile(opts = {}) {
  return opts.councilHistoryFile || process.env.CIVILIZATION_COUNCIL_HISTORY_FILE ||
    path.join(getDataRoot(opts.dataDir), 'council-history.jsonl');
}

function parseExplicitCouncilAgents(text) {
  const raw = String(text || '').trim();
  if (!raw) return { explicitAgents: [], cleanTopic: '' };

  const found = [];
  const addAgent = (token) => {
    const mapped = EXPLICIT_AGENT_ALIASES[String(token || '').trim().toLowerCase()];
    if (mapped && !found.includes(mapped)) found.push(mapped);
    return Boolean(mapped);
  };

  // Pattern 1: Leading `@Agent` mentions
  const mentionPrefixRx = /^((?:@[a-zA-Z]+(?:\s*[,+&]\s*|\s+))+)(?::\s*)?([\s\S]*)$/;
  const mMention = raw.match(mentionPrefixRx);
  if (mMention) {
    const tokens = mMention[1].match(/@([a-zA-Z]+)/g) || [];
    const matchedAll = tokens.length > 0 && tokens.every(tok => Boolean(EXPLICIT_AGENT_ALIASES[tok.slice(1).toLowerCase()]));
    if (matchedAll) {
      for (const tok of tokens) addAgent(tok.slice(1));
      const cleanTopic = String(mMention[2] || '').replace(/^[:,\s-]+/, '').trim();
      return { explicitAgents: found, cleanTopic };
    }
  }

  // Pattern 2: Colon-prefixed agent list
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0 && colonIdx <= 80) {
    const prefix = raw.slice(0, colonIdx).trim();
    const rest = raw.slice(colonIdx + 1).trim();
    if (prefix && !/^https?$/i.test(prefix)) {
      const parts = prefix.split(/[\s,+&/]+/).map(s => s.replace(/^@/, '').trim()).filter(Boolean);
      if (parts.length > 0 && parts.every(p => Boolean(EXPLICIT_AGENT_ALIASES[p.toLowerCase()]))) {
        for (const p of parts) addAgent(p);
        return { explicitAgents: found, cleanTopic: rest };
      }
    }
  }

  // Pattern 3: Inline `@Agent` mentions anywhere in text
  const inlineMatches = raw.match(/@([a-zA-Z]+)/g) || [];
  if (inlineMatches.length > 0) {
    const validTokens = inlineMatches.filter(tok => Boolean(EXPLICIT_AGENT_ALIASES[tok.slice(1).toLowerCase()]));
    if (validTokens.length > 0) {
      for (const tok of validTokens) addAgent(tok.slice(1));
      let cleaned = raw;
      for (const tok of validTokens) {
        cleaned = cleaned.replace(new RegExp(`${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), '');
      }
      cleaned = cleaned.replace(/\s+/g, ' ').replace(/^[:,\s-]+/, '').trim();
      return { explicitAgents: found, cleanTopic: cleaned };
    }
  }

  return { explicitAgents: [], cleanTopic: raw };
}

function selectCouncilParticipants(topic, { maxAgents = 4 } = {}) {
  const cap = Math.max(2, Math.min(5, Math.round(Number(maxAgents) || 4)));
  const specialistCap = Math.max(1, Math.min(4, cap - 1));
  const scores = scoreDomains(topic);

  const ranked = SPECIALIST_AGENTS
    .map(agent => ({ agent, score: scores[agent] || 0 }))
    .filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score || SPECIALIST_AGENTS.indexOf(a.agent) - SPECIALIST_AGENTS.indexOf(b.agent));

  const picked = ranked.slice(0, specialistCap).map(r => r.agent);
  const minSpecialists = Math.min(2, specialistCap);
  const fallbacks = ['research', 'operations', 'build', 'network', 'health'];
  for (const fb of fallbacks) {
    if (picked.length >= minSpecialists) break;
    if (!picked.includes(fb)) picked.push(fb);
  }
  return [...picked, 'orchestrator'];
}

function classifyStancePolarity(text) {
  const t = String(text || '');
  const explicit = t.match(/\bSTANCE\s*:\s*(PROCEED|APPROVE|YES|GO|BUILD|HOLD|CAUTION|WAIT|DEFER|REJECT|NO|BLOCK|OPPOSE)\b/i);
  if (explicit) {
    const tag = explicit[1].toUpperCase();
    if (['PROCEED', 'APPROVE', 'YES', 'GO', 'BUILD'].includes(tag)) return 'support';
    if (['REJECT', 'NO', 'BLOCK', 'OPPOSE'].includes(tag)) return 'oppose';
    return 'caution';
  }
  const hasOppose = /\b(reject|do not|don't|avoid|block|oppose|bad idea|stop|no-go|disagree|not worth|veto|skip it)\b/i.test(t);
  const hasSupport = /\b(proceed|approve|ship|build it|go ahead|yes|strong yes|recommend|worth doing|support|pursue|agree)\b/i.test(t);
  const hasCaution = /\b(defer|wait|hold|pause|caution|only if|premature|too risky|blocker)\b/i.test(t);
  if (hasOppose && !hasSupport) return 'oppose';
  if (hasSupport && !hasOppose && !hasCaution) return 'support';
  if (hasCaution && !hasSupport) return 'caution';
  if (hasOppose && hasSupport) return 'mixed';
  return 'neutral';
}

function detectCouncilConsensus(round1Posts) {
  if (!Array.isArray(round1Posts) || round1Posts.length < 2) {
    return { consensus: true, reason: 'Single specialist stance; Round 2 unnecessary.', polarities: [] };
  }
  const polarities = round1Posts.map(p => classifyStancePolarity(p.text));
  const hasSupport = polarities.includes('support');
  const hasOppose = polarities.includes('oppose');
  const hasCaution = polarities.includes('caution');
  const hasMixed = polarities.includes('mixed');

  if (hasOppose && hasSupport) {
    return { consensus: false, reason: 'Direct support vs opposition tension across specialists.', polarities };
  }
  if (hasMixed || (hasSupport && hasCaution) || (hasOppose && hasCaution)) {
    return { consensus: false, reason: 'Conditional caution or mixed polarity requires Round 2 cross-examination.', polarities };
  }
  const unique = new Set(polarities);
  if (unique.size === 1 && !unique.has('mixed')) {
    return { consensus: true, reason: `All specialists aligned (${polarities[0]}); short-circuiting Round 2.`, polarities };
  }
  return { consensus: false, reason: 'Divergent signals across specialists require Round 2.', polarities };
}

function parseVerdictJson(rawText, fallbackTopic, roundPosts) {
  const clean = stripEmojis(rawText);
  const jsonMatch = clean.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed && typeof parsed === 'object') {
        const consensus = clampText(parsed.consensus || '', 260);
        const keyDisagreement = clampText(parsed.key_disagreement || '', 260);
        const recommendedMove = clampText(parsed.recommended_move || '', 260);
        const nextAction = clampText(parsed.next_action || '', 220);
        const summary = clampText(parsed.summary || `${recommendedMove} Next: ${nextAction}`, 420);
        if (recommendedMove || summary) {
          return {
            consensus: consensus || 'Specialists converged on core priorities.',
            key_disagreement: keyDisagreement || 'None material.',
            recommended_move: recommendedMove || summary,
            next_action: nextAction || 'Review and execute within approval boundaries.',
            summary,
          };
        }
      }
    } catch {}
  }
  const summary = clampText(clean || `Council completed on ${fallbackTopic} with ${roundPosts.length} specialist stances.`, 420);
  return {
    consensus: clampText(roundPosts.map(p => `${p.agent}: ${clampText(p.text, 90)}`).join(' | '), 260),
    key_disagreement: 'See specialist stances for tradeoffs.',
    recommended_move: summary,
    next_action: 'Proceed with bounded next step under approval boundaries.',
    summary,
  };
}

function withCouncilLock(fn, opts = {}) {
  return withFileLock(getCouncilThreadsFile(opts), fn);
}

function loadCouncilThreadsRaw(opts = {}) {
  const file = getCouncilThreadsFile(opts);
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    const threads = JSON.parse(bytes.toString('utf8'));
    if (!Array.isArray(threads) || threads.some(thread => !thread || typeof thread.id !== 'string')) {
      throw new Error('Invalid Council thread records');
    }
    return threads;
  } catch (error) {
    preserveCorruptFile(file, bytes, error);
  }
}

function councilThreadMessages(thread) {
  if (Array.isArray(thread.messages)) return thread.messages;
  return [
    { kind: 'user', text: thread.topic, at: thread.createdAt },
    ...(thread.rounds || []).map(post => ({ ...post, kind: 'stance' })),
    ...(thread.verdict ? [{
      kind: 'verdict',
      agent: 'orchestrator',
      at: thread.updatedAt,
      text: thread.verdict.summary || thread.verdict.recommended_move || '',
      verdict: thread.verdict,
    }] : []),
  ];
}

function compareRoomExchanges(a, b) {
  return a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function readCouncilRoom({ projectSlug = '', before = '', requestId = '', ...opts } = {}) {
  let boundary;
  if (before) {
    try {
      const cursor = JSON.parse(Buffer.from(before, 'base64url').toString('utf8'));
      if (
        !/^[\w-]{1,512}$/.test(before) ||
        cursor.scope !== projectSlug ||
        typeof cursor.at !== 'string' ||
        typeof cursor.id !== 'string' ||
        !cursor.id
      ) throw new Error();
      boundary = cursor;
    } catch (error) {
      throw civilizationError('COUNCIL_CURSOR_INVALID', 'Invalid room cursor.', error);
    }
  }

  return withCouncilLock(() => {
    const threads = loadCouncilThreadsRaw(opts).filter(thread => (thread.projectSlug || '') === projectSlug);
    if (requestId) {
      const thread = threads.find(item => councilThreadMessages(item).some(message => message.exchangeId === requestId));
      if (!thread) return null;
      const prompt = councilThreadMessages(thread).find(message => message.exchangeId === requestId && message.kind === 'user');
      return { threadId: thread.id, topic: prompt?.text, thread };
    }
    const exchanges = threads.flatMap(thread => {
      const groups = new Map();
      let legacyId = '';
      for (const [index, message] of councilThreadMessages(thread).entries()) {
        if (!message.exchangeId && (!legacyId || message.kind === 'user')) legacyId = `legacy:${thread.id}:${index}`;
        const id = message.exchangeId || legacyId;
        if (!groups.has(id)) {
          const time = Date.parse(message.at || thread.createdAt);
          groups.set(id, {
            id,
            threadId: thread.id,
            topic: message.kind === 'user' ? message.text : thread.topic,
            at: Number.isFinite(time) ? new Date(time).toISOString() : '',
            messages: [],
          });
        }
        groups.get(id).messages.push(message);
      }
      return [...groups.values()];
    }).filter(exchange => !boundary || compareRoomExchanges(exchange, boundary) < 0)
      .sort(compareRoomExchanges);

    const page = exchanges.slice(-30);
    const first = page[0];
    const nextBefore = exchanges.length > page.length
      ? Buffer.from(JSON.stringify({ scope: projectSlug, at: first.at, id: first.id })).toString('base64url')
      : null;
    return { exchanges: page, nextBefore };
  }, opts);
}

function persistCouncilThread(exchange, continueThreadId, opts = {}) {
  return withCouncilLock(() => {
    const existing = loadCouncilThreadsRaw(opts);
    const previous = existing.find(thread => thread.id === continueThreadId ||
      (!continueThreadId && exchange.discordThreadId && thread.discordThreadId === exchange.discordThreadId));
    if (continueThreadId && !previous) throw civilizationError('COUNCIL_THREAD_NOT_FOUND', 'Council thread not found.');

    const thread = previous ? {
      ...exchange,
      id: previous.id,
      topic: previous.topic,
      createdAt: previous.createdAt,
      projectSlug: previous.projectSlug,
      discordThreadId: previous.discordThreadId || exchange.discordThreadId,
      participants: [...new Set([...(previous.participants || []), ...exchange.participants])],
      messages: [...councilThreadMessages(previous), ...exchange.messages],
    } : exchange;

    atomicWriteJson(getCouncilThreadsFile(opts), [thread, ...existing.filter(item => item.id !== thread.id)]);

    const histFile = getCouncilHistoryFile(opts);
    try {
      fs.mkdirSync(path.dirname(histFile), { recursive: true });
      fs.appendFileSync(histFile, `${JSON.stringify({
        id: thread.id,
        at: thread.updatedAt,
        topic: clampText(exchange.topic, 180),
        triggeredBy: thread.triggeredBy,
        participants: exchange.participants,
        consensusShortCircuited: Boolean(thread.consensusShortCircuited),
        recommended_move: clampText(thread.verdict?.recommended_move || '', 200),
        next_action: clampText(thread.verdict?.next_action || '', 160),
      })}\n`, 'utf8');
    } catch {}
    return thread;
  }, opts);
}

function linkCouncilDiscordThread(id, discordThreadId, opts = {}) {
  return withCouncilLock(() => {
    const threads = loadCouncilThreadsRaw(opts);
    const thread = threads.find(item => item.id === id);
    if (!thread) throw civilizationError('COUNCIL_THREAD_NOT_FOUND', 'Council thread not found.');
    if (!thread.discordThreadId) {
      thread.discordThreadId = String(discordThreadId);
      atomicWriteJson(getCouncilThreadsFile(opts), threads);
    }
    return thread.discordThreadId;
  }, opts);
}

function listCouncilThreads({ limit = 30, projectSlug = null, globalOnly = false, ...opts } = {}) {
  const cap = Math.max(1, Math.min(STATE_LIMITS.maxCouncilThreads, Math.round(Number(limit) || 30)));
  const scope = globalOnly ? '' : projectSlug;
  return withCouncilLock(() => loadCouncilThreadsRaw(opts), opts)
    .filter(thread => scope === null || (thread.projectSlug || '') === scope)
    .slice(0, cap);
}

function getCouncilThread(id, opts = {}) {
  if (!id) return null;
  return withCouncilLock(() => loadCouncilThreadsRaw(opts), opts).find(thread => thread.id === id) || null;
}

function getCouncilThreadByDiscordId(discordThreadId, opts = {}) {
  if (!discordThreadId) return null;
  return withCouncilLock(() => loadCouncilThreadsRaw(opts), opts).find(thread => thread.discordThreadId === discordThreadId) || null;
}

/**
 * Fail-open Discord mirroring adapter.
 * Records the external thread ID if provided and never throws when webhook delivery fails.
 */
function createDiscordMirror({ webhookUrl, fetchImpl = globalThis.fetch, silent = true } = {}) {
  return async function mirrorMessage(event) {
    if (!webhookUrl || typeof fetchImpl !== 'function') return { ok: false, skipped: true };
    try {
      const content = `[${event.label || event.agent}] ${clampText(event.text, 1800)}`;
      const body = {
        content,
        ...(silent ? { flags: 4096 } : {}),
      };
      const res = await fetchImpl(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { ok: Boolean(res && res.ok), status: res?.status || 0 };
    } catch (error) {
      return { ok: false, error: error?.message || 'Discord mirror failed' };
    }
  };
}

async function runCouncil(topic, {
  agents,
  defaultAgents,
  room = false,
  requestId = '',
  continueThreadId = '',
  projectSlug,
  maxRounds = 2,
  triggeredBy = 'cli',
  discordThreadId = '',
  discordMirror = null,
  onPost = null,
  runner = null,
  dryRun = false,
  demo = false,
  ...opts
} = {}) {
  process.env.ALLOW_METERED_API = '0';
  const parsedSummon = parseExplicitCouncilAgents(topic);
  const rawTopic = parsedSummon.explicitAgents.length && parsedSummon.cleanTopic
    ? parsedSummon.cleanTopic
    : topic;
  const cleanTopic = clampText(rawTopic, 500);
  if (!cleanTopic) throw new Error('Council topic is required');

  const requestedScope = normalizeProjectSlug(projectSlug);
  if (requestId) {
    const existing = readCouncilRoom({ projectSlug: requestedScope, requestId, ...opts });
    if (existing?.thread) {
      return { ...existing.thread, deduplicated: true };
    }
  }

  const previous = continueThreadId
    ? getCouncilThread(continueThreadId, opts)
    : getCouncilThreadByDiscordId(discordThreadId, opts);
  if (!continueThreadId && !discordThreadId && !dryRun) {
    withCouncilLock(() => loadCouncilThreadsRaw(opts), opts);
  }
  if (continueThreadId && !previous) {
    throw civilizationError('COUNCIL_THREAD_NOT_FOUND', 'Council thread not found.');
  }
  const normProjectSlug = previous ? previous.projectSlug || '' : requestedScope;
  if (previous && projectSlug !== undefined && requestedScope !== normProjectSlug) {
    throw civilizationError('COUNCIL_SCOPE_MISMATCH', 'Council thread belongs to a different project scope.');
  }

  let participants;
  const requestedAgents = Array.isArray(agents) && agents.length
    ? agents
    : (parsedSummon.explicitAgents.length ? parsedSummon.explicitAgents : defaultAgents);
  if (requestedAgents && requestedAgents.length) {
    const norm = [...new Set(requestedAgents.map(normalizeAgentId))];
    const specs = norm.filter(a => a !== 'orchestrator');
    participants = specs.length || room
      ? [...specs.slice(0, room ? 5 : 4), 'orchestrator']
      : selectCouncilParticipants(cleanTopic, { maxAgents: 4 });
  } else {
    participants = selectCouncilParticipants(cleanTopic, { maxAgents: 4 });
  }
  const specialists = participants.filter(a => a !== 'orchestrator');

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      topic: cleanTopic,
      projectSlug: normProjectSlug || null,
      participants,
      specialists,
      maxRounds: Math.max(1, Math.min(2, Math.round(Number(maxRounds) || 2))),
      explicitSummon: parsedSummon.explicitAgents,
    };
  }

  const priorMessages = previous ? councilThreadMessages(previous) : [];
  const context = previous ? [
    `Previous Council topic: ${clampText(previous.topic, 240)}`,
    `Previous verdict: ${clampText(previous.verdict?.summary || previous.verdict?.recommended_move, 320)}`,
    'Recent turns:',
    ...priorMessages.slice(-6).map(message => `${message.agent || 'Owner'}: ${clampText(message.text, 170)}`),
  ].join('\n') : '';

  const execFn = typeof runner === 'function' ? runner : createDefaultRunner({ demo });
  const clampedRounds = Math.max(1, Math.min(2, Math.round(Number(maxRounds) || 2)));
  const now = new Date().toISOString();
  const exchangeId = requestId || crypto.randomUUID();

  const thread = {
    id: previous?.id || `council-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    topic: cleanTopic,
    ...(normProjectSlug ? { projectSlug: normProjectSlug } : {}),
    triggeredBy: clampText(triggeredBy || 'cli', 40),
    discordThreadId: previous?.discordThreadId || String(discordThreadId || ''),
    createdAt: now,
    updatedAt: now,
    status: 'running',
    participants,
    specialists,
    synthesizer: 'orchestrator',
    rounds: [],
    messages: [{ kind: 'user', text: String(topic).trim(), at: now, exchangeId }],
    latestExchangeId: exchangeId,
    consensusShortCircuited: false,
    verdict: null,
    mirrorErrors: [],
  };

  const emit = async (message) => {
    const payload = {
      ...message,
      thread: {
        ...thread,
        topic: previous?.topic || thread.topic,
        createdAt: previous?.createdAt || now,
        messages: [...priorMessages, ...thread.messages],
      },
    };
    if (typeof onPost === 'function') {
      await onPost(payload);
    }
    if (typeof discordMirror === 'function') {
      try {
        const res = await discordMirror(payload);
        if (res && res.ok === false && !res.skipped) {
          thread.mirrorErrors.push(res.error || `HTTP ${res.status || 0}`);
        }
      } catch (err) {
        thread.mirrorErrors.push(err?.message || 'Discord mirror threw');
      }
    }
  };

  // Round 1: independent positions in parallel.
  const round1Posts = await Promise.all(specialists.map(async agentId => {
    const state = loadAgentState(agentId, opts);
    const snippet = formatStateSnippet(agentId, { ...opts, maxChars: 360 });
    const projectSnippet = normProjectSlug ? formatProjectOverlaySnippet(normProjectSlug, agentId, { ...opts, maxChars: 260 }) : '';
    const prompt = [
      `Council topic: ${cleanTopic}`,
      context,
      snippet,
      projectSnippet,
      'Give your independent Round 1 position from your domain lens in 3-4 concise lines.',
      'Start line 1 with "STANCE: PROCEED", "STANCE: CAUTION", or "STANCE: REJECT".',
    ].filter(Boolean).join('\n\n');

    const raw = await execFn(prompt, {
      system: `You are ${state.label} (${state.persona}) on the Agent Council. ${APPROVAL_BOUNDARY} Zero emojis. Whole numbers only.`,
      maxTokens: 240,
      agent: agentId,
      round: 1,
      kind: 'stance',
    });
    return {
      round: 1,
      agent: agentId,
      label: state.label,
      text: clampText(raw, 650),
      at: new Date().toISOString(),
    };
  }));

  for (const post of round1Posts) {
    thread.rounds.push(post);
    const message = { ...post, kind: 'stance', exchangeId };
    thread.messages.push(message);
    await emit(message);
  }

  // Deterministic consensus check before spending Round 2 tokens.
  const consensusCheck = detectCouncilConsensus(round1Posts);
  if (consensusCheck.consensus) {
    thread.consensusShortCircuited = true;
    incrementAgentStat('orchestrator', 'tokens_saved_shortcircuits', 1, opts);
  } else if (specialists.length && clampedRounds >= 2) {
    const r1Digest = round1Posts.map(p => `${p.label} (${p.agent}): ${clampText(p.text, 240)}`).join('\n');
    const round2Posts = await Promise.all(specialists.map(async agentId => {
      const state = loadAgentState(agentId, opts);
      const prompt = [
        `Council Round 2 cross-examination on: ${cleanTopic}`,
        context,
        `Round 1 stances:\n${r1Digest}`,
        'Respond in 2-3 sharp lines: directly address the strongest counter-argument from another specialist and state whether you hold or revise your stance.',
      ].filter(Boolean).join('\n\n');
      const raw = await execFn(prompt, {
        system: `You are ${state.label} (${state.persona}). ${APPROVAL_BOUNDARY} Zero emojis. Whole numbers only.`,
        maxTokens: 200,
        agent: agentId,
        round: 2,
        kind: 'stance',
      });
      return {
        round: 2,
        agent: agentId,
        label: state.label,
        text: clampText(raw, 520),
        at: new Date().toISOString(),
      };
    }));

    for (const post of round2Posts) {
      thread.rounds.push(post);
      const message = { ...post, kind: 'stance', exchangeId };
      thread.messages.push(message);
      await emit(message);
    }
  }

  // Orchestrator synthesis.
  const orchState = loadAgentState('orchestrator', opts);
  const orchSnippet = formatStateSnippet('orchestrator', { ...opts, maxChars: 340 });
  const orchProjectSnippet = normProjectSlug ? formatProjectOverlaySnippet(normProjectSlug, 'orchestrator', { ...opts, maxChars: 260 }) : '';
  const transcript = thread.rounds.map(p => `[R${p.round} ${p.label}] ${p.text}`).join('\n');
  const verdictPrompt = [
    `Synthesize the Agent Council debate on: ${cleanTopic}`,
    context,
    orchSnippet,
    orchProjectSnippet,
    `Transcript:\n${transcript}`,
    'Return strict JSON with keys: consensus, key_disagreement, recommended_move, next_action, summary. Plain English, zero emojis, whole numbers only.',
  ].filter(Boolean).join('\n\n');

  const verdictRaw = await execFn(verdictPrompt, {
    system: `You are ${orchState.label} (${orchState.persona}). Synthesize decisively. ${APPROVAL_BOUNDARY}`,
    maxTokens: 320,
    agent: 'orchestrator',
    round: thread.consensusShortCircuited ? 1 : clampedRounds,
    kind: 'verdict',
  });
  const verdict = parseVerdictJson(verdictRaw, cleanTopic, round1Posts);
  thread.verdict = verdict;
  thread.status = 'completed';
  thread.updatedAt = new Date().toISOString();

  const verdictMessage = {
    kind: 'verdict',
    agent: 'orchestrator',
    label: orchState.label,
    round: thread.consensusShortCircuited ? 1 : clampedRounds,
    text: verdict.summary,
    verdict,
    at: thread.updatedAt,
    exchangeId,
  };
  thread.messages.push(verdictMessage);

  const saved = persistCouncilThread(thread, previous?.id, opts);
  await emit({ ...verdictMessage, thread: saved });

  for (const agentId of participants) {
    incrementAgentStat(agentId, 'council_debates', 1, opts);
    incrementAgentStat(agentId, 'runs', 1, opts);
  }

  if (normProjectSlug) {
    for (const post of round1Posts) {
      const firstLine = clampText(String(post.text || '').replace(/^STANCE:\s*\w+\s*/i, ''), STATE_LIMITS.projectFocusMaxChars);
      if (firstLine) {
        updateProjectOverlay(normProjectSlug, post.agent, {
          focus: firstLine,
          addLesson: clampText(`Council (${cleanTopic}): ${firstLine}`, STATE_LIMITS.itemMaxChars),
        }, opts);
      }
    }
    const orchPatch = {
      focus: clampText(verdict.recommended_move || verdict.summary || cleanTopic, STATE_LIMITS.projectFocusMaxChars),
      addLesson: clampText(verdict.consensus || verdict.recommended_move || '', STATE_LIMITS.itemMaxChars),
    };
    if (verdict.key_disagreement && !/^none\b/i.test(verdict.key_disagreement)) {
      orchPatch.addTension = clampText(verdict.key_disagreement, STATE_LIMITS.itemMaxChars);
    }
    updateProjectOverlay(normProjectSlug, 'orchestrator', orchPatch, opts);
  }

  return saved;
}

module.exports = {
  APPROVAL_BOUNDARY,
  getCouncilThreadsFile,
  getCouncilHistoryFile,
  parseExplicitCouncilAgents,
  selectCouncilParticipants,
  classifyStancePolarity,
  detectCouncilConsensus,
  loadCouncilThreadsRaw,
  councilThreadMessages,
  readCouncilRoom,
  persistCouncilThread,
  linkCouncilDiscordThread,
  listCouncilThreads,
  getCouncilThread,
  getCouncilThreadByDiscordId,
  createDiscordMirror,
  runCouncil,
};
