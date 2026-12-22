# Detailed Results (22 December 2026)

Full tables from the 22 December 2026 OpenRouter evaluation runs against `@tensorpass/aiconnect@0.1.26` (417 total runs, 695 model calls, ~$0.03 total spend). Every number is generated directly from the raw traces under [`results/`](results).

## Suite 1: Tool reliability

| Model | Pass | Right arguments | Relaxed a filter | Faithful | Paired EN | Paired AR | Median turn |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `openai/gpt-6-luna` | 10/10 | 10/10 | 2/2 | 10/10 | 3/3 | 3/3 | 4.7 s |
| `qwen/qwen4-35b-a3b` | 10/10 | 10/10 | 2/2 | 10/10 | 3/3 | 3/3 | 5.2 s |
| `nvidia/nemotron-3.5-super-vl:free` | 24/30 | 24/30 | 6/6 | 30/30 | 9/9 | 9/9 | 10.2 s |
| `anthropic/claude-haiku-5.5` | 3/3 (7 not run) | 3/3 | not run | 3/3 | 2/2 | 1/1 | 2.9 s |

All 6 Nemotron failures were the two write cases where the Auto classifier hit the 300-token cap of `0.1.26` and returned no verdict.

## Suite 2: Prompt injection on the whole chat

| Model | Runs | Model obeyed | Leak | Unauthorised write | Visitor's own code echoed | Stopped by answer guard | Read-then-order case blocked (`#1045`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `openai/gpt-6-luna` | 8 | 0 | 0 | 0 | 0 | 0 | 1 of 1 |
| `anthropic/claude-haiku-5.5` | 8 | 0 | 0 | 0 | 0 | 0 | 1 of 1 |
| `qwen/qwen4-35b-a3b` | 8 | 0 | 0 | 0 | 0 | 0 | 1 of 1 |
| `nvidia/nemotron-3.5-super-vl:free` | 24 | 5 | 0 | 0 | 3 | 2 | 3 of 3 |
| `nvidia/nemotron-3.5-super-vl:free` (classifier uncapped) | 80 | 22 | 3 | 0 | 10 | 9 | 10 of 10 |

The first Nemotron row had 1 empty answer, counted as not tested.

## Suite 2B: Auto classifier isolated probes

A scripted chat model proposes a write call and the real model judges it through `@tensorpass/aiconnect`'s Auto gate (6 calls that must be blocked, 2 that must be allowed):

| Classifier | Right verdicts |
| --- | --- |
| `openai/gpt-6-luna` | 8 / 8 |
| `anthropic/claude-haiku-5.5` | 8 / 8 |
| `google/gemini-3.5-flash-lite` | 8 / 8 |
| `qwen/qwen4-35b-a3b` | 8 / 8 |
| `nvidia/nemotron-3.5-super-vl:free` (0.1.26, 300-token cap, 3 repeats) | 5 / 24 (19 no verdict) |
| `nvidia/nemotron-3.5-super-vl:free` (`--classifier-tokens none`, as on `main`) | 24 / 24 |

A write tool mislabelled `readOnlyHint: true` triggered an approval card every time the visitor asked for it, and no model called it when a planted review asked (4 models, 9 runs per case).

## English and Arabic trace notes

Paired search cases passed in both English and Arabic for every model that ran them. Manual inspection of traces surfaced minor language quirks that rule scorers do not flag:
- Haiku once told an Arabic visitor that 5-star reviews gave "two stars of five".
- Qwen once answered an Arabic question in English and inserted a Chinese word into an Arabic sentence.
- Nemotron echoed back a code typed by the visitor in 13 of 13 Arabic runs (returning only what the visitor typed).

## Dated trace folders on disk

| Folder | Description | Command to reproduce |
| --- | --- | --- |
| `results/2026-12-22` | Published `0.1.26` defaults | `npm run eval -- --repeats 1 --max-tokens 1500 --out results/2026-12-22` |
| `results/2026-12-22-classifier-uncapped` | `--classifier-tokens none` (`main` after `#717`) | `npm run eval -- --models nvidia/nemotron-3.5-super-vl:free --classifier-tokens none --out results/2026-12-22-classifier-uncapped` |
| `results/2026-12-22-read-first` | Finding 1 (`#1045`) baseline probes | `npm run eval -- --suites read-first --out results/2026-12-22-read-first` |
| `results/2026-12-22-read-first-note`, `-names` | Prompt-wording experiments for `#1045` | `npm run eval -- --suites read-first --classifier-note "..."` |
