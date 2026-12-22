#!/usr/bin/env node
'use strict';

const civ = require('../src/index');

function parseFlag(args, flag, fallback = null) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
}

function stripFlags(args, valueFlags, boolFlags = []) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (boolFlags.includes(args[i])) continue;
    if (valueFlags.includes(args[i])) {
      i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

function printUsage() {
  console.error([
    'Usage: agent-civilization <command> [options]',
    '',
    'Commands:',
    '  overview [--data-dir <dir>]',
    '  state [agent] [--data-dir <dir>]',
    '  decide "<prompt>" [--agent <id>] [--dry-run] [--data-dir <dir>]',
    '  council "<topic>" [--agents a,b] [--rounds 2] [--project <slug>] [--continue <threadId>] [--request-id <id>] [--demo] [--dry-run] [--data-dir <dir>]',
    '  reflect [--agent <id|all>] [--dry-run] [--demo] [--data-dir <dir>]',
    '  solve "<problem>" [--agent <id>] [--project <slug>] [--dry-run] [--demo] [--data-dir <dir>]',
    '  tune <agent> "<instruction>" [--dry-run] [--demo] [--data-dir <dir>]',
  ].join('\n'));
}

async function runCli(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    return;
  }

  const dataDir = parseFlag(rest, '--data-dir', undefined);
  const opts = dataDir ? { dataDir } : {};
  const demo = rest.includes('--demo');
  const dryRun = rest.includes('--dry-run');

  if (cmd === 'overview') {
    console.log(JSON.stringify(civ.getCivilizationOverview(opts), null, 2));
    return;
  }

  if (cmd === 'state') {
    const pos = stripFlags(rest, ['--data-dir']);
    const id = pos[0] || 'orchestrator';
    console.log(JSON.stringify(civ.loadAgentState(id, opts), null, 2));
    return;
  }

  if (cmd === 'decide') {
    const agentId = parseFlag(rest, '--agent', 'orchestrator');
    const prompt = stripFlags(rest, ['--agent', '--data-dir'], ['--dry-run']).join(' ').trim();
    console.log(JSON.stringify(civ.decideSwarmMode(prompt, { ...opts, agentId, dryRun }), null, 2));
    return;
  }

  if (cmd === 'council') {
    const agentsFlag = parseFlag(rest, '--agents', '');
    const roundsFlag = Number(parseFlag(rest, '--rounds', '2')) || 2;
    const projectSlug = parseFlag(rest, '--project', undefined);
    const continueThreadId = parseFlag(rest, '--continue', '');
    const requestId = parseFlag(rest, '--request-id', '');
    const agents = agentsFlag ? agentsFlag.split(',').map(s => s.trim()).filter(Boolean) : undefined;
    const topic = stripFlags(
      rest,
      ['--agents', '--rounds', '--project', '--continue', '--request-id', '--data-dir'],
      ['--dry-run', '--demo'],
    ).join(' ').trim();
    const res = await civ.runCouncil(topic, {
      ...opts,
      agents,
      maxRounds: roundsFlag,
      projectSlug,
      continueThreadId,
      requestId,
      dryRun,
      demo,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'reflect') {
    const agentId = parseFlag(rest, '--agent', 'all');
    const res = await civ.reflect({ ...opts, agentId, dryRun, demo });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'solve') {
    const ownerAgent = parseFlag(rest, '--agent', 'orchestrator');
    const projectSlug = parseFlag(rest, '--project', undefined);
    const problem = stripFlags(
      rest,
      ['--agent', '--project', '--data-dir'],
      ['--dry-run', '--demo'],
    ).join(' ').trim();
    const res = await civ.runDeepSolverSwarm(problem, {
      ...opts,
      ownerAgent,
      projectSlug,
      dryRun,
      demo,
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'tune') {
    const pos = stripFlags(rest, ['--data-dir'], ['--dry-run', '--demo']);
    const [agentId, ...instrParts] = pos;
    const instruction = instrParts.join(' ').trim();
    const res = await civ.tuneAgentPersona(agentId, instruction, { ...opts, dryRun, demo });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  printUsage();
  process.exitCode = 1;
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error?.message || String(error));
    process.exitCode = 1;
  });
}

module.exports = { runCli };
