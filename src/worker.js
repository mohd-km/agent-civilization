'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const citizens = require('./citizens');
const personas = require('./personas');
const council = require('./council');
const swarms = require('./swarms');

process.env.ALLOW_METERED_API = '0';

async function dispatch(operation, payload = {}) {
  switch (operation) {
    case 'council':
      return council.runCouncil(payload.topic, payload.options || {});
    case 'reflect':
      return citizens.reflect(payload.options || {});
    case 'solve':
      return swarms.runDeepSolverSwarm(payload.problem, payload.options || {});
    case 'tune':
      return personas.tuneAgentPersona(payload.agentId, payload.instruction, payload.options || {});
    case 'overview':
      return require('./index').getCivilizationOverview(payload.options || {});
    default:
      throw Object.assign(new Error(`Unknown worker operation: ${operation}`), { code: 'UNKNOWN_OPERATION' });
  }
}

dispatch(workerData?.operation, workerData?.payload)
  .then((result) => {
    parentPort.postMessage({ ok: true, result });
  })
  .catch((error) => {
    parentPort.postMessage({
      ok: false,
      code: error?.code || 'WORKER_ERROR',
      error: error?.message || String(error),
    });
  });
