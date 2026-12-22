'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  const waitMs = Math.max(1, Math.round(Number(ms) || 1));
  Atomics.wait(SLEEP_ARRAY, 0, 0, waitMs);
}

function stripEmojis(text) {
  return String(text || '')
    .replace(/[#*0-9]\uFE0F?\u20E3|[\u{1F1E6}-\u{1F1FF}]|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*/gu, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampText(text, maxChars) {
  const clean = stripEmojis(text);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, Math.max(0, maxChars));
  return `${clean.slice(0, maxChars - 3).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}...`;
}

function clampList(items, maxItems, itemMaxChars) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const clean = clampText(item, itemMaxChars);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function wholeNonNeg(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.round(n));
}

function normalizeProjectSlug(slug) {
  return String(slug || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function civilizationError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function atomicWriteJson(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode });
  fs.renameSync(tmp, filePath);
}

/**
 * Cross-process file lock using atomic O_EXCL lockfile creation with stale-lock recovery.
 */
function withFileLock(targetFile, fn, { timeoutMs = 10000, staleMs = 30000, retryMs = 15 } = {}) {
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = `${targetFile}.lock`;
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${token}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch (statError) {
        if (statError.code === 'ENOENT') continue;
      }
      if (Date.now() >= deadline) {
        throw civilizationError('LOCK_TIMEOUT', `Timed out waiting for lock on ${path.basename(targetFile)}`);
      }
      sleepSync(retryMs + Math.floor(Math.random() * 10));
    }
  }

  try {
    return fn();
  } finally {
    try {
      const current = fs.readFileSync(lockFile, 'utf8').trim();
      if (current === token) fs.unlinkSync(lockFile);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

/**
 * Preserve a malformed JSON store in place and write a dated, hashed .corrupt-* backup.
 */
function preserveCorruptFile(filePath, bytes, cause) {
  const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const mtime = Math.round(fs.statSync(filePath).mtimeMs);
  const backup = `${filePath}.corrupt-${mtime}-${hash}`;
  try {
    fs.writeFileSync(backup, bytes, { flag: 'wx', mode: 0o600 });
  } catch (backupError) {
    if (backupError.code !== 'EEXIST') throw backupError;
  }
  throw civilizationError(
    'COUNCIL_STORE_CORRUPT',
    `Store is corrupt. Original preserved and copied to ${backup}`,
    cause,
  );
}

/**
 * Run a civilization operation inside an isolated Node.js worker_threads Worker
 * so synchronous locking and file I/O never stall a host HTTP/bridge event loop.
 */
function runInWorker(operation, payload = {}, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const workerPath = path.join(__dirname, 'worker.js');
    const worker = new Worker(workerPath, {
      workerData: { operation, payload },
      env: { ...process.env, ALLOW_METERED_API: '0' },
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate().catch(() => {});
      reject(civilizationError('WORKER_TIMEOUT', `Worker timed out after ${timeoutMs}ms on ${operation}`));
    }, timeoutMs);

    worker.on('message', (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (msg && msg.ok) resolve(msg.result);
      else {
        const err = civilizationError(msg?.code || 'WORKER_ERROR', msg?.error || 'Worker execution failed');
        reject(err);
      }
    });

    worker.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    worker.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(civilizationError('WORKER_EXIT', `Worker exited with code ${code}`));
      }
    });
  });
}

/**
 * Create a deterministic local demo runner or OpenAI-compatible local/free runner.
 * Enforces ALLOW_METERED_API=0 by default.
 */
function createDefaultRunner({ demo = false, endpoint = process.env.CIVILIZATION_LLM_URL, model = process.env.CIVILIZATION_LLM_MODEL || 'qwen3:8b' } = {}) {
  return async function defaultRunner(prompt, meta = {}) {
    process.env.ALLOW_METERED_API = '0';

    if (!demo && endpoint) {
      const url = endpoint.endsWith('/chat/completions')
        ? endpoint
        : `${endpoint.replace(/\/+$/, '')}/v1/chat/completions`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            ...(meta.system ? [{ role: 'system', content: meta.system }] : []),
            { role: 'user', content: prompt },
          ],
          max_tokens: meta.maxTokens || 320,
          temperature: 0.2,
        }),
      });
      if (!response.ok) {
        throw civilizationError('LLM_UPSTREAM_ERROR', `Local/free LLM endpoint returned HTTP ${response.status}`);
      }
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw civilizationError('LLM_EMPTY_REPLY', 'Local/free LLM endpoint returned an empty reply');
      }
      return stripEmojis(content);
    }

    if (meta.kind === 'tune') {
      const parsed = JSON.parse(prompt);
      const instr = clampText(parsed.instruction || 'Keep guidance concise and verified.', 170);
      return JSON.stringify({
        worldview: clampText(`${parsed.worldview ? `${parsed.worldview} ` : ''}${instr}`, 500),
        heuristic: instr,
      });
    }

    if (meta.kind === 'reflection') {
      return JSON.stringify({
        worldview: 'Maintain verified, compact domain state across sessions with zero drift.',
        active_hypotheses: ['Bounded state caps preserve KV-cache hit rates across long runs'],
        recent_lessons: ['Promote lessons only when confirmed across multiple projects'],
        open_tensions: ['Balance fast single-turn latency against deeper multi-angle checks'],
      });
    }

    if (meta.kind === 'verdict') {
      return JSON.stringify({
        consensus: 'All participating specialists favor a bounded, reversible rollout with clear telemetry.',
        key_disagreement: 'Speed of initial rollout versus depth of upfront verification.',
        recommended_move: 'Ship the smallest reversible slice behind a feature gate and measure live behavior.',
        next_action: 'Run the test suite, verify invariants, and review outcomes before expanding scope.',
        summary: 'Ship a bounded, reversible slice first, verify invariants, and expand only after live telemetry confirms stability.',
      });
    }

    if (meta.stage === 'verify') {
      const match = prompt.match(/Candidates:\s*(\[[\s\S]*\])$/);
      const candidates = match ? JSON.parse(match[1]) : [{ id: 1 }];
      return JSON.stringify(candidates.map(c => ({
        id: c.id,
        claims: [{ claim: `Candidate ${c.id} satisfies boundary conditions`, evidence: 'Checked against stated constraints' }],
        gaps: [],
      })));
    }

    if (meta.stage === 'solve' || meta.stage === 'refine') {
      return `Result (${meta.role || 'solver'}): Derived bounded solution under stated constraints. Check: verify edge-case invariants with deterministic fixtures.`;
    }

    if (meta.agent === 'operations') {
      return 'STANCE: CAUTION. Verify unit economics and downside exposure before committing resources.';
    }
    if (meta.agent === 'build') {
      return 'STANCE: PROCEED. The architecture is modular, testable, and reversible with low maintenance overhead.';
    }
    return 'STANCE: PROCEED. Evidence supports moving forward with a bounded, measurable experiment.';
  };
}

module.exports = {
  stripEmojis,
  clampText,
  clampList,
  wholeNonNeg,
  normalizeProjectSlug,
  civilizationError,
  atomicWriteJson,
  withFileLock,
  preserveCorruptFile,
  runInWorker,
  createDefaultRunner,
};
