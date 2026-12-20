/**
 * Offline pipeline test runner: imports the suite modules in order (each
 * executes its sections on import), then reports. The suite files keep the
 * original section numbering from before the split. No pi, no network, no
 * config file — pure logic. Run: node test/offline.mjs
 */

import { state } from "./helpers.mjs";

import "./suite-flow.mjs";
import "./suite-commands.mjs";
import "./suite-surfacing.mjs";
import "./suite-config.mjs";
import "./suite-prompts.mjs";
import "./suite-eval.mjs";

console.log(state.failures === 0 ? "\nALL PASS" : `\n${state.failures} FAILURE(S)`);
process.exit(state.failures === 0 ? 0 : 1);
