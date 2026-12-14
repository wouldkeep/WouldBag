export const cliSmokeTaskType = 'cli-smoke';
export const maxCliInstructions = 16000;

const textTypes = Object.freeze({
  codex: Object.freeze(['analysis', 'testing']),
  'gemini-antigravity': Object.freeze(['verification']),
  dsh: Object.freeze([]),
});

const smokeOutputs = Object.freeze({
  codex: 'WOULDBAG_CODEX_CLI_OK',
  'gemini-antigravity': 'WOULDBAG_ANTIGRAVITY_CLI_OK',
  dsh: 'WOULDBAG_DSH_CLI_OK',
});
const nonce = /^WB_CLI_SMOKE_[A-F0-9]{16}$/;

export function cliTypes(agentId) {
  return Object.hasOwn(textTypes, agentId) ? [cliSmokeTaskType, ...textTypes[agentId]] : [];
}

export function smokeOutputAllowed(agentId, output, allowCustom = false) {
  return typeof output === 'string' && cliTypes(agentId).length > 0 &&
    (nonce.test(output) || smokeOutputs[agentId] === output ||
      (allowCustom && /^[A-Z0-9_]{1,80}$/.test(output) && !Object.values(smokeOutputs).includes(output)));
}

export function cliTaskPayload(task, { allowCustomSmokeOutput = true } = {}) {
  if (!cliTypes(task.agentId).includes(task.taskType) || task.executionMode === 'external') {
    return { reason: 'status-or-type' };
  }
  if (!Array.isArray(task.inputs) || task.inputs.length) return { reason: 'inputs-not-empty' };
  if (task.taskType !== cliSmokeTaskType) {
    if (typeof task.instructions !== 'string' || !task.instructions.trim() ||
        task.instructions.length > maxCliInstructions) return { reason: 'invalid-instructions' };
    return { prompt: task.instructions, reason: 'allowed-task-type' };
  }
  const outputs = task.expectedOutputs;
  if (!Array.isArray(outputs) || outputs.length > 1) return { reason: 'unsupported-output-contract' };
  if (outputs.length === 1 && smokeOutputs[task.agentId] === outputs[0]) {
    return { output: outputs[0], reason: 'agent-fixed-expected-output' };
  }
  if (typeof task.instructions === 'string' && nonce.test(task.instructions) &&
      (!outputs.length || outputs[0] === task.instructions)) {
    return { output: task.instructions, reason: 'nonce-in-instructions' };
  }
  if (allowCustomSmokeOutput && outputs.length === 1 && smokeOutputAllowed(task.agentId, outputs[0], true)) {
    return { output: outputs[0], reason: 'custom-expected-output' };
  }
  return { reason: 'unsupported-output-contract' };
}
