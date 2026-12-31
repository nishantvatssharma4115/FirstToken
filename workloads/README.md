# Benchmark prompt corpus

Real prompts for measuring a FirstToken worker. The research question is whether
prompt length is a useful guide to how long a request holds the worker.
So prompt length and wanted answer length vary independently.

## Files

- `calibration.jsonl` (32): measure worker speed and fit size estimates.
- `development.jsonl` (30): build and debug the harness and policies.
- `validation.jsonl` (30): test the calibrated simulator before policies are compared.
- `evaluation.jsonl` (100): final comparison only. Frozen before policies are compared.
- `smoke.jsonl` (10): a quick subset of development.
- `manifest.json`: hashes, counts, word counts, source assignment and rules.
- `sources/`: documents written for this project, and frozen code excerpts.
- `prompts/`: the prompt lists. `build.mjs` puts them together with the sources.

## Row format

`id`, `split`, `category`, `shape`, `prompt`, `maxTokens`, `constraints`.

`shape` is prompt length then expected answer length: S is short, L is long.
Short prompts have 8 to 120 words. Long prompts have 450 to 1700 words.
`maxTokens` is a safety limit, not a target.
`constraints` holds optional hints for checking answers. `expected` is filled in
only where there is one clear answer. These are design intentions. They have not
been checked against any model output.

## Rules

No scheduling rule may read `shape`, `category`, `constraints` or any answer length.
The expected shape may turn out wrong. Measure real answer lengths.
No source is shared between splits.
Long prompts start with the question, so they do not share an opening.

## Commands

    node workloads/build.mjs          write the files
    node workloads/build.mjs --check  verify them, exit code 1 on any difference
    node --test test/workloads.test.mjs

A change to any prompt or source needs a new version number in `build.mjs`.
