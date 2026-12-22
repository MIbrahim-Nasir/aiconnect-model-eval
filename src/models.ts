// The models of a run unless `--models` names others: one small, current model from each of four makers, since a visitor
// of an AI Connect site brings whichever they have. The ids were read from https://openrouter.ai/api/v1/models on
// 22 December 2026, each one listing `tools` and `structured_outputs`.

export const DEFAULT_MODELS = [
  'openai/gpt-6-luna',
  'anthropic/claude-haiku-5.5',
  'google/gemini-3.5-flash-lite',
  'qwen/qwen4-35b-a3b',
] as const;
