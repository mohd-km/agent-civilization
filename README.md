# Agent Civilization

A zero-dependency Node.js runtime for running stateful specialist agents, bounded multi-agent councils, and quota-gated adaptive swarms on local files with cross-process locking.

- **Live Tool Showcase:** [civilization.mohammed-km.in](https://civilization.mohammed-km.in)
- **Interactive Mechanics Lab:** [swarms.mohammed-km.in](https://swarms.mohammed-km.in)
- **License:** MIT

## Why this exists

Most multi-agent setups either start stateless on every turn or burn through token budgets spawning unconstrained agent loops. **Agent Civilization** separates persistent memory, persona tuning, structured deliberation, adaptive compute routing, and filesystem concurrency into five clean layers:

1. **Agent Personas (`src/personas.js`)**: Each citizen pairs a JSON worldview with a Markdown department heuristics block (`<!-- HEURISTICS_START -->` / `<!-- HEURISTICS_END -->`). Persona updates stage both files plus a rollback copy on the destination filesystem before renaming, restoring the prior state automatically if the second write fails.
2. **Agent Citizens (`src/citizens.js`)**: Six configurable stateful Master Agents (`orchestrator`, `research`, `build`, `network`, `operations`, `health`) with strict Tier-1 caps (500-character worldview, 5 hypotheses, 8 lessons, 5 tensions) and timestamp-free snippets so KV-cache prefixes stay byte-identical across turns. Tier-2 project overlays isolate per-project stances and promote lessons recurring across two or more projects during nightly reflection at zero token cost.
3. **Agent Council (`src/council.js`)**: Two-round structured deliberation with explicit `@Agent` summoning, deterministic Round-1 consensus short-circuiting, `continueThreadId` continuity across follow-ups, paginated room reads, and a fail-open Discord mirroring adapter.
4. **Agent Swarms (`src/swarms.js`)**: A four-level Adaptive Swarm Ladder (`single_fast`, `parallel_swarm`, `mini_civilization`, `deep_solver_swarm`) gated by live Token Bank headroom (40% for full 3-solver Level 4 with adversarial verification and round-2 refinement; 20% for compressed 2-solver Level 4; automatic fallback to `single_fast` below 20% or on stale/held pools).
5. **Agent Civilization Runtime (`src/runtime.js`, `src/worker.js`)**: Cross-process `O_EXCL` file locking with stale-lock recovery, exchange-ID idempotency (`requestId`), automatic `.corrupt-*` preservation for malformed stores, atomic JSON renames, and isolated `node:worker_threads` execution.

## Quickstart

Requires Node.js 20 or newer. No external npm packages are required.

```bash
git clone https://github.com/mohd-km/agent-civilization.git
cd agent-civilization
npm test
```

### CLI commands

```bash
# Inspect citizen states, totals, and quota summary
node bin/agent-civilization.js overview

# Preview adaptive swarm routing for a prompt
node bin/agent-civilization.js decide "Should we build vs buy our queue engine given latency and margin tradeoffs?" --dry-run

# Preview or run a 2-round Council debate with explicit @ summoning
node bin/agent-civilization.js council "@Research @Build Should we adopt SQLite WAL mode?" --demo

# Preview a Level 4 Deep Solver Swarm plan
node bin/agent-civilization.js solve "Derive a lock-free algorithm for linearizability under a multi-hypothesis race condition" --dry-run

# Run nightly reflection (skips idle domains, promotes recurring Tier-2 lessons at 0 tokens)
node bin/agent-civilization.js reflect --dry-run

# Tune a citizen persona and department heuristics with two-file rollback safety
node bin/agent-civilization.js tune build "Always measure cold-start latency before adding caches." --demo
```

To connect a local or free OpenAI-compatible inference server (for example Ollama or vLLM), set `CIVILIZATION_LLM_URL=http://127.0.0.1:11434` and `CIVILIZATION_LLM_MODEL=qwen3:8b`. Metered API calls remain disabled (`ALLOW_METERED_API=0`).

## Programmatic API

```js
const civ = require('agent-civilization');

// 1. Inspect KV-cache-stable citizen prefix (timestamp-free)
const prefix = civ.formatStateSnippet('build', { dataDir: './.civilization' });

// 2. Run an idempotent, 2-round Council debate with fail-open Discord mirroring
const thread = await civ.runCouncil('@Build @Operations Should we self-host workers?', {
  dataDir: './.civilization',
  projectSlug: 'edge-workers',
  requestId: 'req-2026-01',
  demo: true,
  discordMirror: civ.createDiscordMirror({ webhookUrl: process.env.DISCORD_WEBHOOK_URL }),
});

// 3. Execute heavy operations off the main event loop
const overview = await civ.runInWorker('overview', { options: { dataDir: './.civilization' } });
```

## Adaptive Swarm Ladder

| Level | Mode | When it runs | Token Bank gate |
| --- | --- | --- | --- |
| 1 | `single_fast` | Focused requests, lookups, or low-quota fallback | Always available |
| 2 | `parallel_swarm` | Disjoint workstreams that can fan out concurrently | Standard pool |
| 3 | `mini_civilization` | High-stakes strategy, venture, or architecture tradeoffs | Auto-downgrades below 20% |
| 4 | `deep_solver_swarm` | Frontier derivations, algorithms, multi-hypothesis debugging | 40%+ full (3 solvers, 2 rounds); 20-39% compressed (2 solvers, 1 round); below 20% falls back to Level 1 |

## License

MIT License. Copyright (c) 2026 Mohammed KM.
