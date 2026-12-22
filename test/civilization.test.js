'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const civ = require('../src/index');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-civ-test-'));
}

function freshQuota(remainingPct, extra = {}) {
  return {
    generatedAt: new Date().toISOString(),
    accounts: {
      primary: {
        label: 'pool-a',
        fast: { remainingPct, resetMs: Date.now() + 3600e3 },
      },
      ...extra,
    },
  };
}

test('Layer 1 (Personas): two-file rollback restores state when department rename fails', async () => {
  const dir = makeTempDir();
  const opts = { dataDir: dir };
  civ.updateAgentState('build', { worldview: 'Original build worldview.', recent_lessons: ['Keep APIs small.'] }, opts);
  const deptFile = civ.ensureDepartmentFile('build', opts);
  const originalDept = fs.readFileSync(deptFile, 'utf8');

  let renameCalls = 0;
  await assert.rejects(
    () => civ.tuneAgentPersona('build', 'Always benchmark cold start before optimizing.', {
      ...opts,
      runner: async () => JSON.stringify({
        worldview: 'Updated build worldview.',
        heuristic: 'Always benchmark cold start before optimizing.',
      }),
      renameSync(src, dest) {
        renameCalls += 1;
        if (renameCalls === 2) {
          throw Object.assign(new Error('Simulated EXDEV on department rename'), { code: 'EXDEV' });
        }
        return fs.renameSync(src, dest);
      },
    }),
    /Simulated EXDEV/,
  );

  const afterState = civ.loadAgentState('build', opts);
  assert.equal(afterState.worldview, 'Original build worldview.');
  assert.deepEqual(afterState.recent_lessons, ['Keep APIs small.']);
  assert.equal(fs.readFileSync(deptFile, 'utf8'), originalDept);
});

test('Layer 1 (Personas): rejects invalid markers and commits valid two-file tuning', async () => {
  const dir = makeTempDir();
  const opts = { dataDir: dir };
  const deptFile = civ.ensureDepartmentFile('research', opts);

  const updated = await civ.tuneAgentPersona('research', 'Cite primary benchmarks before making claims.', {
    ...opts,
    demo: true,
  });
  assert.ok(updated.recent_lessons[0].includes('Cite primary benchmarks'));
  const deptContent = fs.readFileSync(deptFile, 'utf8');
  assert.ok(deptContent.includes('- Cite primary benchmarks before making claims.'));

  assert.throws(
    () => civ.updateDepartmentHeuristics('<!-- HEURISTICS_START -->\nnot a bullet\n<!-- HEURISTICS_END -->\n', 'Rule'),
    /must be bullets/,
  );
  assert.throws(
    () => civ.validatePersonaTuning('unknown-agent', 'Valid instruction'),
    /valid agent ID/,
  );
});

test('Layer 2 (Citizens): Tier-1 caps, KV-cache timestamp-free snippet, Tier-2 overlay & zero-token lesson promotion', async () => {
  const dir = makeTempDir();
  const opts = { dataDir: dir };

  const longWorldview = 'A'.repeat(700);
  civ.updateAgentState('research', {
    worldview: longWorldview,
    active_hypotheses: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
    recent_lessons: ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9'],
    open_tensions: ['t1', 't2', 't3', 't4', 't5', 't6'],
  }, opts);

  const state = civ.loadAgentState('research', opts);
  assert.equal(state.worldview.length, 500);
  assert.equal(state.active_hypotheses.length, 5);
  assert.equal(state.recent_lessons.length, 8);
  assert.equal(state.open_tensions.length, 5);

  const snippet1 = civ.formatStateSnippet('research', opts);
  civ.incrementAgentStat('research', 'runs', 1, opts);
  const snippet2 = civ.formatStateSnippet('research', opts);
  assert.equal(snippet1, snippet2, 'KV-cache snippet must be byte-identical after timestamp/counter changes');
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(snippet1), 'Snippet must not contain timestamps');

  // Tier-2 project overlays across 2 projects with a shared recurring lesson
  const recurring = 'Measure cold latency before introducing a caching layer.';
  civ.updateProjectOverlay('alpha-service', 'build', { focus: 'Edge API', addLesson: recurring }, opts);
  civ.updateProjectOverlay('alpha-service', 'operations', { focus: 'Keep infra under budget' }, opts);
  civ.updateProjectOverlay('beta-service', 'build', { focus: 'Worker queue', addLesson: recurring }, opts);

  const overlaySnippet = civ.formatProjectOverlaySnippet('alpha-service', 'build', opts);
  assert.ok(overlaySnippet.includes('Edge API'));
  assert.ok(overlaySnippet.includes('Peers: operations:'));

  // Zero-token nightly reflection promotes recurring lesson without calling runner
  let llmCalls = 0;
  const ref = await civ.reflect({
    ...opts,
    agentId: 'build',
    events: [],
    runner: async () => { llmCalls += 1; return '{}'; },
  });
  assert.equal(llmCalls, 0);
  assert.equal(ref.results[0].status, 'promoted_overlay_lessons');
  assert.equal(ref.results[0].tokensSpent, false);
  assert.ok(civ.loadAgentState('build', opts).recent_lessons.includes(recurring));
});

test('Layer 3 (Council): explicit @ summoning, consensus short-circuit, continueThreadId, idempotency & fail-open Discord mirror', async () => {
  const dir = makeTempDir();
  const opts = { dataDir: dir };

  const parsed = civ.parseExplicitCouncilAgents('@Research @Build Should we adopt SQLite WAL mode?');
  assert.deepEqual(parsed.explicitAgents, ['research', 'build']);
  assert.equal(parsed.cleanTopic, 'Should we adopt SQLite WAL mode?');

  // Aligned Round 1 stances should short-circuit Round 2
  const calls = [];
  const alignedThread = await civ.runCouncil('@Research @Build Should we adopt SQLite WAL mode?', {
    ...opts,
    projectSlug: 'storage-engine',
    requestId: 'req-001',
    discordMirror: async () => { throw new Error('Discord 503 outage'); },
    runner: async (prompt, meta) => {
      calls.push(meta);
      if (meta.kind === 'verdict') {
        return JSON.stringify({
          consensus: 'Adopt WAL mode.',
          key_disagreement: 'None.',
          recommended_move: 'Enable WAL mode with checkpoint tuning.',
          next_action: 'Run concurrency benchmarks.',
          summary: 'Enable WAL mode and verify checkpoint cadence.',
        });
      }
      return 'STANCE: PROCEED. WAL mode improves concurrent readers without blocking writers.';
    },
  });

  assert.equal(alignedThread.consensusShortCircuited, true);
  assert.equal(alignedThread.rounds.every(r => r.round === 1), true);
  assert.ok(alignedThread.mirrorErrors.length > 0, 'Fail-open Discord mirror errors should be recorded, not thrown');

  // Exchange-ID idempotency: retrying same requestId returns saved thread without re-running LLM
  const prevCallCount = calls.length;
  const deduped = await civ.runCouncil('@Research @Build Should we adopt SQLite WAL mode?', {
    ...opts,
    projectSlug: 'storage-engine',
    requestId: 'req-001',
    runner: async () => { throw new Error('Should not re-run LLM on duplicate requestId'); },
  });
  assert.equal(deduped.deduplicated, true);
  assert.equal(deduped.id, alignedThread.id);
  assert.equal(calls.length, prevCallCount);

  // Follow-up with continueThreadId and opposing stances triggers Round 2
  const continued = await civ.runCouncil('What about network filesystem deployments?', {
    ...opts,
    agents: ['research', 'build'],
    projectSlug: 'storage-engine',
    continueThreadId: alignedThread.id,
    requestId: 'req-002',
    runner: async (prompt, meta) => {
      if (meta.kind === 'verdict') {
        return JSON.stringify({
          consensus: 'Use WAL on local disks only.',
          key_disagreement: 'NFS locking risk.',
          recommended_move: 'Restrict WAL to local NVMe.',
          next_action: 'Document local-disk requirement.',
          summary: 'Restrict WAL to local disks.',
        });
      }
      if (meta.agent === 'build') return 'STANCE: PROCEED. Local NVMe handles WAL cleanly.';
      return 'STANCE: REJECT. WAL breaks on shared NFS mounts.';
    },
  });
  assert.equal(continued.id, alignedThread.id);
  assert.equal(continued.consensusShortCircuited, false);
  assert.ok(continued.rounds.some(r => r.round === 2));
});

test('Layer 4 (Swarms): Level 1-4 Adaptive Ladder, Token Bank headroom gates & adversarial refinement', async () => {
  const dir = makeTempDir();
  const opts = { dataDir: dir };

  // Level 1: quick lookup
  const l1 = civ.decideSwarmMode('What is the status of the build?', { ...opts, dryRun: true });
  assert.equal(l1.level, 1);
  assert.equal(l1.mode, 'single_fast');

  // Level 2: parallel swarm
  const l2 = civ.decideSwarmMode('Audit the API latency and benchmark the database schema in parallel across multiple repos.', { ...opts, dryRun: true });
  assert.equal(l2.level, 2);
  assert.equal(l2.mode, 'parallel_swarm');

  // Level 3: mini_civilization with high quota vs <20% auto-downgrade
  const l3High = civ.decideSwarmMode('Should I build vs buy our authentication layer given compliance and margin tradeoffs?', {
    ...opts,
    quotaSnapshot: freshQuota(65),
    dryRun: true,
  });
  assert.equal(l3High.level, 3);
  assert.equal(l3High.mode, 'mini_civilization');

  const l3Low = civ.decideSwarmMode('Should I build vs buy our authentication layer given compliance and margin tradeoffs?', {
    ...opts,
    quotaSnapshot: freshQuota(12),
    dryRun: true,
  });
  assert.equal(l3Low.level, 1);
  assert.equal(l3Low.downgraded, true);

  // Level 4: deep_solver_swarm headroom tiers (55% high -> 3 solvers/2 rounds; 25% moderate -> 2 solvers/1 round; 10% -> single_fast)
  const problem = 'Derive a lock-free algorithm for linearizability under a multi-hypothesis race condition in ring buffers.';
  const l4High = civ.decideSwarmMode(problem, { ...opts, quotaSnapshot: freshQuota(55), dryRun: true });
  assert.equal(l4High.level, 4);
  assert.equal(l4High.solverCount, 3);
  assert.equal(l4High.maxRounds, 2);

  const l4Mod = civ.decideSwarmMode(problem, { ...opts, quotaSnapshot: freshQuota(25), dryRun: true });
  assert.equal(l4Mod.level, 4);
  assert.equal(l4Mod.solverCount, 2);
  assert.equal(l4Mod.maxRounds, 1);
  assert.equal(l4Mod.compressed, true);

  const l4Low = civ.decideSwarmMode(problem, { ...opts, quotaSnapshot: freshQuota(10), dryRun: true });
  assert.equal(l4Low.level, 1);
  assert.equal(l4Low.downgraded, true);

  // Full Level 4 execution with adversarial verifier finding a fixable gap and round-2 refinement closing it
  let verifyRound = 0;
  const solved = await civ.runDeepSolverSwarm(problem, {
    ...opts,
    quotaSnapshot: freshQuota(70),
    runner: async (prompt, meta) => {
      if (meta.stage === 'solve') return `Candidate from ${meta.role}: atomic CAS with epoch reclamation.`;
      if (meta.stage === 'refine') return 'Refined candidate: added memory barrier ordering proof.';
      if (meta.stage === 'verify') {
        verifyRound += 1;
        if (verifyRound === 1) {
          return JSON.stringify([
            { id: 1, claims: [{ claim: 'Epoch reclamation prevents ABA', evidence: 'Verified pointer monotonicity' }], gaps: [{ issue: 'Missing acquire-release fence', fixable: true }] },
            { id: 2, claims: [{ claim: 'Bounded wait on enqueue', evidence: 'Finite CAS retry step' }], gaps: [] },
            { id: 3, claims: [{ claim: 'Cache-line padding avoids false sharing', evidence: '64-byte aligned head/tail' }], gaps: [] },
          ]);
        }
        return JSON.stringify([
          { id: 1, claims: [{ claim: 'Epoch reclamation with acquire-release fence is linearizable', evidence: 'Checked happens-before edge' }], gaps: [] },
        ]);
      }
      return '';
    },
  });
  assert.equal(solved.ok, true);
  assert.equal(solved.verified, true);
  assert.equal(solved.callsUsed, 6);
  assert.equal(solved.gaps.length, 0);
});

test('Layer 5 (Runtime): .corrupt-* preservation, isolated worker thread, and cross-process locking', async () => {
  const dir = makeTempDir();
  const opts = { dataDir: dir };

  // 1. Corrupt store preservation
  const threadsFile = civ.getCouncilThreadsFile(opts);
  fs.mkdirSync(path.dirname(threadsFile), { recursive: true });
  fs.writeFileSync(threadsFile, '{ malformed json !!!', 'utf8');
  assert.throws(() => civ.listCouncilThreads(opts), /Store is corrupt/);
  const backups = fs.readdirSync(path.dirname(threadsFile)).filter(f => f.includes('.corrupt-'));
  assert.equal(backups.length, 1);

  // 2. Isolated worker thread execution
  const dir2 = makeTempDir();
  const overview = await civ.runInWorker('overview', { options: { dataDir: dir2 } });
  assert.ok(overview.agents.orchestrator);
  assert.equal(overview.totals.runs, 0);

  // 3. Cross-process concurrency test: 6 independent Node processes incrementing the same citizen state
  const script = `
    const civ = require(${JSON.stringify(path.resolve(__dirname, '../src/index.js'))});
    for (let i = 0; i < 5; i++) {
      civ.incrementAgentStat('build', 'runs', 1, { dataDir: ${JSON.stringify(dir2)} });
    }
  `;
  await Promise.all(Array.from({ length: 6 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: 'inherit' });
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`child exited ${code}`))));
  })));
  const finalState = civ.loadAgentState('build', { dataDir: dir2 });
  assert.equal(finalState.stats.runs, 30, 'Cross-process file lock must prevent lost increments');
});

test('CLI: overview, solve --dry-run, council --dry-run, reflect --dry-run, tune --dry-run', () => {
  const dir = makeTempDir();
  const bin = path.resolve(__dirname, '../bin/agent-civilization.js');

  const ov = JSON.parse(execFileSync(process.execPath, [bin, 'overview', '--data-dir', dir], { encoding: 'utf8' }));
  assert.equal(Object.keys(ov.agents).length, 6);

  const solve = JSON.parse(execFileSync(process.execPath, [bin, 'solve', 'Prove convergence bound for stochastic optimization under coupled constraints', '--dry-run', '--data-dir', dir], { encoding: 'utf8' }));
  assert.equal(solve.dryRun, true);
  assert.ok(solve.plan);

  const council = JSON.parse(execFileSync(process.execPath, [bin, 'council', '@Build @Operations Should we self-host queues?', '--dry-run', '--data-dir', dir], { encoding: 'utf8' }));
  assert.equal(council.dryRun, true);
  assert.deepEqual(council.explicitSummon, ['build', 'operations']);

  const reflect = JSON.parse(execFileSync(process.execPath, [bin, 'reflect', '--dry-run', '--data-dir', dir], { encoding: 'utf8' }));
  assert.equal(reflect.dryRun, true);

  const tune = JSON.parse(execFileSync(process.execPath, [bin, 'tune', 'build', 'Prefer zero-dependency modules.', '--dry-run', '--data-dir', dir], { encoding: 'utf8' }));
  assert.equal(tune.dryRun, true);
  assert.equal(tune.agent, 'build');
});
