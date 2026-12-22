'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { clampText, civilizationError, createDefaultRunner } = require('./runtime');
const {
  MASTER_AGENTS,
  STATE_LIMITS,
  getDataRoot,
  normalizeAgentId,
  stateFilePath,
  loadAgentState,
  withAgentStateLock,
  applyStatePatch,
} = require('./citizens');

function getDepartmentsDir(opts = {}) {
  return opts.departmentsDir || process.env.CIVILIZATION_DEPARTMENTS_DIR || path.join(getDataRoot(opts.dataDir), 'departments');
}

function departmentFilePath(agentId, opts = {}) {
  const id = normalizeAgentId(agentId);
  const fileName = id === 'orchestrator' ? 'personal.md' : `${id}.md`;
  return path.join(getDepartmentsDir(opts), fileName);
}

function ensureDepartmentFile(agentId, opts = {}) {
  const file = departmentFilePath(agentId, opts);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const id = normalizeAgentId(agentId);
    const title = id === 'orchestrator' ? 'Orchestrator' : `${id[0].toUpperCase()}${id.slice(1)}`;
    fs.writeFileSync(file, `# ${title} Department\n\n<!-- HEURISTICS_START -->\n<!-- HEURISTICS_END -->\n`, 'utf8');
  }
  return file;
}

function validatePersonaTuning(agentId, instruction) {
  const agent = typeof agentId === 'string' ? agentId.trim().toLowerCase() : '';
  const text = typeof instruction === 'string' ? instruction.trim() : '';
  if (!['main', 'personal', ...MASTER_AGENTS].includes(agent)) {
    throw civilizationError('COUNCIL_TUNING_INPUT', 'Choose a valid agent ID.');
  }
  if (!text || text.length > 1000) {
    throw civilizationError('COUNCIL_TUNING_INPUT', 'Enter an instruction of 1 to 1,000 characters.');
  }
  return { agent: normalizeAgentId(agent), instruction: text };
}

function updateDepartmentHeuristics(original, heuristic) {
  const start = '<!-- HEURISTICS_START -->';
  const end = '<!-- HEURISTICS_END -->';
  const newline = original.match(/\r?\n/)?.[0] || '\n';
  const starts = [...original.matchAll(/<!-- HEURISTICS_START -->/g)];
  const ends = [...original.matchAll(/<!-- HEURISTICS_END -->/g)];
  const bullet = `- ${heuristic}`;

  if (!starts.length && !ends.length) {
    const gap = original.endsWith(newline + newline) ? '' : original.endsWith(newline) ? newline : newline + newline;
    return original + (original ? gap : '') + [start, bullet, end, ''].join(newline);
  }

  const startAt = starts[0]?.index;
  const endAt = ends[0]?.index;
  const bodyAt = startAt + start.length;
  if (
    starts.length !== 1 ||
    ends.length !== 1 ||
    startAt >= endAt ||
    (startAt !== 0 && original[startAt - 1] !== '\n') ||
    !/^\r?\n/.test(original.slice(bodyAt)) ||
    original[endAt - 1] !== '\n' ||
    !/^(?:\r?\n|$)/.test(original.slice(endAt + end.length))
  ) {
    throw new Error('Department heuristics markers are malformed');
  }

  const lines = original.slice(bodyAt, endAt).split(/\r?\n/).filter(line => line.trim());
  if (lines.some(line => !/^[-*+]\s+\S/.test(line))) {
    throw new Error('Department heuristics must be bullets');
  }

  const key = text => text.replace(/^[-*+]\s+/, '').normalize('NFC').trim().toLowerCase();
  const next = [bullet, ...lines.filter(line => key(line) !== key(bullet))].slice(0, 15);
  return original.slice(0, bodyAt) + newline + next.join(newline) + newline + original.slice(endAt);
}

/**
 * Stage both files plus an exact rollback copy on their destination filesystems before committing.
 * If the department rename fails, the state file is restored atomically.
 */
function writePersonaFiles(stateFile, updated, departmentFile, document, { renameSync = fs.renameSync } = {}) {
  const staged = [];
  let rollback;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.mkdirSync(path.dirname(departmentFile), { recursive: true });

  const stage = (file, contents, mode) => {
    const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    staged.push(temp);
    fs.writeFileSync(temp, contents, { flag: 'wx', mode });
    return temp;
  };

  try {
    let saved;
    let mode = 0o600;
    try {
      saved = fs.readFileSync(stateFile);
      mode = fs.statSync(stateFile).mode & 0o777;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const deptMode = fs.statSync(departmentFile).mode & 0o777;
    const stateTemp = stage(stateFile, `${JSON.stringify(updated, null, 2)}\n`, mode);
    const deptTemp = stage(departmentFile, document, deptMode);
    if (saved) rollback = stage(stateFile, saved, mode);

    renameSync(stateTemp, stateFile);
    try {
      renameSync(deptTemp, departmentFile);
    } catch (error) {
      try {
        if (rollback) fs.renameSync(rollback, stateFile);
        else fs.unlinkSync(stateFile);
      } catch (restoreError) {
        if (rollback) staged.splice(staged.indexOf(rollback), 1);
        throw new AggregateError(
          [error, restoreError],
          `Persona rollback failed${rollback ? `; recovery copy at ${rollback}` : ''}`,
        );
      }
      throw error;
    }
  } finally {
    for (const temp of staged) {
      try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') console.error(error.message); }
    }
  }
}

async function tuneAgentPersona(agentId, instruction, opts = {}) {
  const { agent, instruction: text } = validatePersonaTuning(agentId, instruction);
  process.env.ALLOW_METERED_API = '0';

  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      agent,
      instruction: text,
      stateFile: stateFilePath(agent, opts),
      departmentFile: departmentFilePath(agent, opts),
    };
  }

  const execFn = typeof opts.runner === 'function' ? opts.runner : createDefaultRunner({ demo: opts.demo });
  const prior = loadAgentState(agent, { ...opts, strict: true });
  const reply = await execFn(JSON.stringify({
    instruction: text,
    persona: prior.persona,
    worldview: prior.worldview,
    recent_lessons: prior.recent_lessons,
  }), {
    system: 'Apply the owner instruction to this agent persona. Return only a JSON object with worldview (up to 500 characters), heuristic (one actionable sentence up to 180 characters), or both. Preserve standing safety boundaries. No emoji.',
    maxTokens: 330,
    agent,
    kind: 'tune',
  });

  let parsed;
  try { parsed = JSON.parse(reply); } catch {}
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    Object.entries(parsed).some(([key, value]) => !['worldview', 'heuristic'].includes(key) || typeof value !== 'string')
  ) {
    throw new Error('Model returned an invalid persona update');
  }

  const worldview = clampText(parsed.worldview, STATE_LIMITS.worldviewMaxChars);
  const heuristic = clampText(parsed.heuristic, STATE_LIMITS.itemMaxChars) ||
    clampText(worldview.split(/(?<=[.!?])\s+/)[0], STATE_LIMITS.itemMaxChars);
  if (!heuristic || /<!--|-->/.test(heuristic)) {
    throw new Error('Model returned an invalid persona heuristic');
  }

  const departmentFile = opts.createDepartmentIfMissing !== false
    ? ensureDepartmentFile(agent, opts)
    : departmentFilePath(agent, opts);

  return withAgentStateLock(agent, () => {
    const current = loadAgentState(agent, { ...opts, strict: true });
    const original = fs.readFileSync(departmentFile, 'utf8');
    const document = updateDepartmentHeuristics(original, heuristic);
    const updated = applyStatePatch(agent, current, {
      ...(worldview ? { worldview } : {}),
      recent_lessons: [heuristic, ...current.recent_lessons],
    });
    writePersonaFiles(stateFilePath(agent, opts), updated, departmentFile, document, {
      renameSync: opts.renameSync,
    });
    return updated;
  }, opts);
}

module.exports = {
  getDepartmentsDir,
  departmentFilePath,
  ensureDepartmentFile,
  validatePersonaTuning,
  updateDepartmentHeuristics,
  writePersonaFiles,
  tuneAgentPersona,
};
