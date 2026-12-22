// cli-args.mjs — the agent's arguments: argv in, config out. Pure; unit-tested
// in test/agent-cli.test.mjs.
//
//   node agent/agent.mjs "<task>" --provider anthropic --model claude-opus-5-6 --driver-host 100.64.0.11
//
// The task is every non-flag token, joined with spaces. An unknown flag is an
// error (exit 2), so a typo cannot silently change a run.

import { defaultModelFor, supportsTemperature } from './models.mjs';
import { LLM_PROVIDERS, DECISION_PROVIDERS, HYBRID_PROVIDER, parseHybridModel } from './providers/index.mjs';
import { ESCALATION_MODES } from './decision/escalate.mjs';

export const VALUE_FLAGS = new Set([
  '--provider', '--model', '--temperature',
  '--driver-host', '--driver-port', '--simulator',
  '--max-steps', '--askuser-timeout', '--no-progress-abort',
  '--trace-dir', '--run-id', '--effort',
  '--escalation-threshold', '--escalation-mode', '--web-search',
]);
export const BOOLEAN_FLAGS = new Set(['--help', '--no-web-search']);
export const EFFORTS = ['low', 'medium', 'high', 'max'];
export const WEB_SEARCH_MODES = ['built-in', 'on-demand'];
const PROVIDERS = [...LLM_PROVIDERS, ...DECISION_PROVIDERS, HYBRID_PROVIDER];

export function parseAgentArgs(argv) {
  const flags = {};
  const bools = new Set();
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) { words.push(t); continue; }
    if (BOOLEAN_FLAGS.has(t)) { bools.add(t); continue; }
    if (!VALUE_FLAGS.has(t)) return fail(`unknown flag "${t}". Run with --help for the list.`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) return fail(`${t} needs a value.`);
    if (!(t in flags)) flags[t] = v;
    i++;
  }
  if (bools.has('--help')) return { help: true, config: null, error: null };

  const task = words.join(' ').trim();
  if (!task) return fail('no task given.');

  const provider = flags['--provider'] || 'anthropic';
  if (!PROVIDERS.includes(provider)) return fail(`--provider must be one of ${PROVIDERS.join(', ')} (got "${provider}").`);
  const model = flags['--model'] || defaultModelFor(provider);
  if (provider === HYBRID_PROVIDER) { try { parseHybridModel(model); } catch (e) { return fail(e.message); } }

  const int = (name, dflt, min, max) => {
    const raw = flags[name];
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) return NaN;
    return Math.min(n, max);
  };
  const maxSteps = int('--max-steps', 25, 1, 300);            // capped: a typo cannot burn an account unattended
  if (Number.isNaN(maxSteps)) return fail(`--max-steps must be a whole number of at least 1 (got "${flags['--max-steps']}").`);
  const driverPort = int('--driver-port', 22087, 1, 65535);
  if (Number.isNaN(driverPort)) return fail(`--driver-port must be a port number (got "${flags['--driver-port']}").`);
  const askUserTimeoutSec = int('--askuser-timeout', 300, 0, 86400);   // 0 = wait forever
  if (Number.isNaN(askUserTimeoutSec)) return fail(`--askuser-timeout must be whole seconds (got "${flags['--askuser-timeout']}").`);
  const noProgressAbort = int('--no-progress-abort', 8, 0, 300);      // 0 = never stop for lack of progress
  if (Number.isNaN(noProgressAbort)) return fail(`--no-progress-abort must be a whole number (got "${flags['--no-progress-abort']}").`);

  let temperature = null;
  if (flags['--temperature'] !== undefined) {
    const t = Number(flags['--temperature']);
    if (!Number.isFinite(t) || t < 0 || t > 2) return fail(`--temperature must be a number from 0 to 2 (got "${flags['--temperature']}").`);
    if (DECISION_PROVIDERS.includes(provider) || provider === HYBRID_PROVIDER) return fail(`--provider ${provider} takes no --temperature.`);
    if (!supportsTemperature(provider, model, t)) return fail(`${model} does not accept --temperature (reasoning models use their default).`);
    temperature = t;
  }

  const effort = flags['--effort'] ?? null;
  if (effort !== null && !EFFORTS.includes(effort)) return fail(`--effort must be one of ${EFFORTS.join(', ')} (got "${effort}").`);

  let escalationThreshold = 0.5;
  if (flags['--escalation-threshold'] !== undefined) {
    const t = Number(flags['--escalation-threshold']);
    if (!Number.isFinite(t) || t < 0 || t > 1) return fail(`--escalation-threshold must be a number from 0 to 1 (got "${flags['--escalation-threshold']}").`);
    escalationThreshold = t;
  }

  const escalationMode = flags['--escalation-mode'] || 'step';
  if (!ESCALATION_MODES.includes(escalationMode)) return fail(`--escalation-mode must be one of ${ESCALATION_MODES.join(', ')} (got "${escalationMode}").`);

  const webSearchMode = flags['--web-search'] || 'built-in';
  if (!WEB_SEARCH_MODES.includes(webSearchMode)) return fail(`--web-search must be one of ${WEB_SEARCH_MODES.join(', ')} (got "${webSearchMode}").`);

  const simulator = flags['--simulator'] || null;
  const driverHost = flags['--driver-host'] || (simulator ? '127.0.0.1' : null);
  if (!driverHost) return fail('--driver-host is required: the address of the phone\'s runner (or pass --simulator <udid>).');

  return {
    help: false, error: null,
    config: {
      task, provider, model, temperature, effort,
      webSearch: !bools.has('--no-web-search'), webSearchMode,
      escalationThreshold, escalationMode,
      driverHost, driverPort, simulator,
      maxSteps, askUserTimeoutSec, noProgressAbort,
      traceDir: flags['--trace-dir'] || null,
      runId: flags['--run-id'] || null,
    },
  };
}

function fail(message) { return { help: false, config: null, error: { message: `ERROR: ${message}`, exitCode: 2 } }; }

export function helpText() {
  return `Usage: node agent/agent.mjs "<task>" [flags]

Operates an iPhone through the XCTest runner on it until the task is done.

Model:
  --provider P           anthropic | openai | gemini (default: anthropic); a decision model:
                         openai-decisions (the Decisions API) | typesafe (Jev); or hybrid, a decision
                         model that hands some steps to an LLM; see agent/decision/
  --model M              model ID (default: the provider's default in models.mjs); for hybrid,
                         "<decision provider>:<model>+<llm provider>:<model>"
  --temperature T        0-2; only for models that accept it
  --effort E             reasoning effort: low | medium | high | max (default: the provider's default)
  --no-web-search        offer the model no web search (for benchmarks whose apps hold fictional data)
  --web-search M         built-in (default): the provider's own search tool rides on every request;
                         on-demand (OpenAI): a small search tool of ours, and the provider's search
                         is asked only when the model calls it (4,300 fewer tokens a request)
  --escalation-threshold P   hybrid: a decision below this probability goes to the LLM (default 0.5)
  --escalation-mode M    hybrid: step (the LLM takes one step at a time; default) or sticky (it keeps
                         control until it calls handBack or concludes, at most 5 steps in a row)

Device:
  --driver-host H        the phone's runner address (required for a phone)
  --driver-port N        the runner's port (default: 22087)
  --simulator UDID       drive a booted simulator instead: lists its apps with simctl;
                         --driver-host defaults to 127.0.0.1

Limits:
  --max-steps N          model requests before the run must conclude (default: 25, at most 300)
  --askuser-timeout S    seconds to wait for an answer to a question (default: 300; 0 = forever)
  --no-progress-abort N  stop after N steps without the screen changing (default: 8; 0 = never)

Record:
  --trace-dir D          write the full record of the run here (see agent/README.md)
  --run-id R             an identifier stamped into the record

Exit codes: 0 done · 1 not done · 2 bad arguments · 42 the model API failed · 43 the phone stopped answering`;
}
