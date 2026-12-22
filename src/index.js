'use strict';

const runtime = require('./runtime');
const citizens = require('./citizens');
const personas = require('./personas');
const council = require('./council');
const swarms = require('./swarms');

function getCivilizationOverview(opts = {}) {
  const agents = citizens.loadAllAgentStates(opts);
  const recentThreads = council.listCouncilThreads({ ...opts, limit: 10 });
  const quota = swarms.getQuotaSummary(opts.quotaSnapshot || null, opts);
  const totals = {
    runs: 0,
    swarms_spawned: 0,
    civilizations_spawned: 0,
    solver_swarms_spawned: 0,
    council_debates: 0,
    tokens_saved_shortcircuits: 0,
  };
  for (const state of Object.values(agents)) {
    for (const key of Object.keys(totals)) {
      totals[key] += runtime.wholeNonNeg(state.stats?.[key], 0);
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    agents,
    recentThreads,
    quota,
    totals,
    efficiency: {
      single_fast: Math.max(
        0,
        totals.runs -
          totals.swarms_spawned -
          totals.civilizations_spawned -
          totals.solver_swarms_spawned -
          totals.council_debates,
      ),
      parallel_swarm: totals.swarms_spawned,
      mini_civilization: totals.civilizations_spawned,
      deep_solver_swarm: totals.solver_swarms_spawned,
      council_debates: agents.orchestrator.stats.council_debates,
      tokens_saved_shortcircuits: totals.tokens_saved_shortcircuits,
    },
  };
}

module.exports = {
  ...runtime,
  ...citizens,
  ...personas,
  ...council,
  ...swarms,
  getCivilizationOverview,
};
