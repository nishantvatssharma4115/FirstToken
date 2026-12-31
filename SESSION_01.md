# Session 1: a real language model

Started 31 December 2026, from commit `7f4ce2f` (281 tests, all checks passing, verified again before any change).
Goal: find out whether the scheduling results, so far simulated, survive a real model on this Mac.

## Decisions and why

| Decision | Reason |
|---|---|
| llama.cpp instead of Ollama | It was already installed. It reports progress while reading a prompt, exact token counts and its own timings, and lets us switch off its prompt cache and shared memory. Both would distort a comparison of rules |
| Qwen2.5-1.5B-Instruct, 4-bit, 1.12 GB | Fits an 8 GB Mac that already swaps. Free licence, ungated official file, answers directly without a hidden thinking phase, ordinary attention, so that reading cost grows evenly with length. A 3B model needs about 2 GB. Newer small models of the same size have hybrid attention and thinking modes, which would complicate the measurement |
| Places in the model server = at least the number of workers, never fewer | Otherwise a second queue forms inside the server and no rule decides anything |
| Temperature 0 and a fixed seed | The same prompt should get the same answer under every rule, so that answer length cannot be mistaken for an effect of the rule |
| Repetition is counted in trials, not requests | Requests in one queue delay each other |
| Analysis code written before any policy result existed | So that the numbers cannot shape the method |

## Log

- Baseline verified, corpus of 192 real prompts written and checked (calibration 32, development 30, validation 30, evaluation 100).
- Shared connection code moved out of the Ollama adapter (`runtime/upstream.js`), llama.cpp adapter added, 29 Ollama tests still pass.
- Model downloaded with the user's approval, fingerprint verified. First real answer: "Bonjour." at 22:19.
- The Mac was on battery with Low Power Mode on. Every run now records the power state.
