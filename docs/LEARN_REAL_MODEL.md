# Learn FirstToken with a real model

This is the sequel to [LEARN.md](../LEARN.md). That guide explains queues, scheduling rules, prediction and simulation. This one explains what changes when a real language model does the work. Read LEARN.md first, at least chapters [1](../LEARN.md#1-what-a-language-model-does-when-it-answers), [4](../LEARN.md#4-shortest-first), [13](../LEARN.md#13-simulation-versus-measurement), [14](../LEARN.md#14-continuous-batching-and-the-kv-cache) and [15](../LEARN.md#15-concurrency-in-the-live-server).

Each chapter has the same parts: an everyday picture, the proper names, a check by hand, the place in the code, and one question. The answers come near the end.

**The setup.** One laptop with an Apple M3 chip and 8 GB of memory. One model, Qwen2.5-1.5B-Instruct. One model server, llama.cpp. [REAL_MODEL.md](REAL_MODEL.md) explains how to start it. [The protocol](../real/PROTOCOL.md) explains the experiment.

**Three kinds of numbers in this guide.**

| Label | Meaning |
|---|---|
| Low Power Mode | Measured on this laptop while it was saving battery. File: `research/results/real-hardware-low-power.json`. Valid, but only for that state |
| Estimate | Worked out from known facts. Nobody measured it |
| Practice numbers | Invented, to make a calculation easy |

Measured speeds in chapters 1 to 12 come from Low Power Mode unless they say otherwise. Chapter 13 puts the same measurements at normal power beside them. The last part, about the experiment, uses normal power only.

## 1. What a model file is

**An everyday picture.** A sound mixer has many sliders. The machine is the same in every studio. The positions of the sliders make the sound. A model file is a list of slider positions.

**The proper names.**

- A **parameter**, or **weight**, is one number that was learned in training.
- "1.5 billion parameters" means that the model has about 1.5 billion such numbers.
- The **architecture** says how the numbers are combined. It is a fixed recipe of multiplications and additions.
- A **GGUF** file holds the weights, a description of the architecture, and the list of tokens. llama.cpp reads this format.

**Check it by hand.** The exact count for this model is 1,543,714,304 parameters. Memory is count times bytes per number.

| Format | Bytes per number | Memory for the weights |
|---|---:|---:|
| 32-bit | 4 | 6.17 GB |
| 16-bit | 2 | 3.09 GB |
| 8-bit | 1 | 1.54 GB |

**Where it lives.** `runtime/llama-server.js`, function `findModel`, looks for the file in `.firsttoken/models/`. The fingerprint in REAL_MODEL.md proves that you have the same file.

**Check yourself.** How much memory do the weights of a 7-billion-parameter model need in 16-bit?

## 2. Quantization

**An everyday picture.** You note the heights of a class. "1.7 m" takes less space than "1.7034 m". You lose a little detail.

**The proper name.** **Quantization** stores each weight with fewer bits. With 4 bits there are only 16 possible values. So the weights are cut into small groups. Each group gets its own scale, which says what the 16 values mean there.

**Check the idea by hand** (practice numbers). A group of weights lies between -0.6 and 0.9. Sixteen values have 15 steps between them. One step is 1.5 / 15 = 0.1. The weight 0.23 becomes step (0.23 + 0.6) / 0.1 = 8.3, rounded to 8. Reading it back gives -0.6 + 8 × 0.1 = 0.2. The error is 0.03. It can never be more than half a step, 0.05.

**Check this very file.** Its name says `q4_k_m`. That is a mix, not pure 4-bit.

- The 4-bit format also stores its scales. That makes 4.5 bits per weight.
- Some tables use a finer format with 6.5625 bits per weight.
- The file holds the table of words twice: once for reading tokens in, once for choosing tokens out. So it holds 1,777,088,000 numbers, more than the 1.54 billion of the model.

| Part | Numbers | Bits each | Size |
|---|---:|---:|---:|
| 4-bit tables | 1,345,388,544 | 4.5 | 756.8 MB |
| 6-bit tables | 431,554,560 | 6.5625 | 354.0 MB |
| Small tables, not quantized | 144,896 | 32 | 0.6 MB |
| Description and token list | | | 5.9 MB |
| **Whole file** | | | **1,117.3 MB** |

That is the 1.12 GB you download. The average is 5.0 bits per stored number. The 16-bit model needs 3.09 GB, so the file is about 2.8 times smaller.

**The price.** Rounding changes the answers a little. This project did not measure how much quality is lost.

**Where it lives.** The table was read from the header of the model file. The result files record the name `Q4_K_M` and the size in bytes under `environment.model`.

**Check yourself.** Why is this "4-bit" file larger than 1.54 billion × half a byte?

## 3. Unified memory, and why 8 GB swaps

**An everyday picture.** Two cooks share one worktop. Nobody carries bowls between two kitchens. But when the worktop is full, things go into the cellar, and every trip there is slow.

**The proper names.**

- The **CPU** is the general processor. The **GPU** does many simple sums at once. Here the GPU runs the model.
- In many computers the GPU has its own memory, and data must be copied there. Apple silicon has **unified memory**: one memory for both.
- **Swap** is the cellar. When memory is full, the system moves pages to the SSD and brings them back on demand.

**Check it by hand.** The weights take 1.12 GB. The notes for four requests take 4 × 117 MB = 0.47 GB (chapter 7). Together that is 1.59 GB, plus some working space. macOS, a browser and an editor want several GB more, so 8 GB fills up quickly. In Low Power Mode the hardware test ran for 150 seconds with 3.9 to 4.1 GB of swap in use. The model server itself held about 1.5 GB, with two places.

**What swapping would cost** (estimate). Writing a token needs almost all the weights. Suppose a tenth of them, about 0.1 GB, had to come from an SSD at 3 GB per second. That takes 33 ms. The gap between tokens was 32.5 ms, so it would double.

Swap in use is not the same as swapping now. Old pages of a sleeping browser can lie there without harm. So the experiment looks at the change during a run.

**Where it lives.** `real/system.mjs` reads free memory, swap, GPU and processor use once per second. `real/run.mjs` stops when less than 8% of memory is free.

**Check yourself.** Why would a 3B model of about 2 GB be a poor choice here?

## 4. Loading, cold start and warm start

**An everyday picture.** In the morning a baker lights the oven and fetches flour from the store. The first loaf takes long. For the second one the oven is hot.

**The proper names.**

- **Loading** starts the server process, reads the file, gives the GPU access to the weights, reserves memory for the notes and prepares the GPU programs.
- A **cold start** is a request that has to wait for this, or that runs just after it.
- A **warm start** finds everything ready.
- The **file cache** is memory in which the system keeps files it has read lately. So a second start can be fast although the process is new.

**Check it by hand** (estimate). Reading 1.12 GB from an SSD at 3 GB per second takes about 0.4 seconds. The rest is other work.

**What was measured (Low Power Mode).** Three starts took 1.8, 0.9 and 1.2 seconds. The file was probably already in the file cache, so this is not a true cold start. REAL_MODEL.md warns of up to 20 seconds.

The first request after loading took 300, 237 and 683 ms. The second took 658, 472 and 643 ms. In two of three starts the first one was even faster. Three pairs with this much scatter do not prove that there is no warm-up cost. So the experiment still throws away a warm-up run.

**Where it lives.** `startLlamaServer` asks `/health` every 25 ms until the server is ready, and reports `loadMs`. The warm-up is in `real/run.mjs`.

**Check yourself.** Why can the second start of a program be faster, although the first process has ended?

## 5. Tokens, and why characters / 4 is only an estimate

**An everyday picture.** You pack a sentence into boxes. There is a ready-made box for "queue". A rare word has none, so you cut it into pieces that do.

**The proper names.** The **tokenizer** cuts text into tokens. The **vocabulary** is the list of all boxes, here 151,936 entries. **Byte pair encoding** is the method. It starts with single bytes. It joins two neighbours if that pair is in a learned list, best pair first. It stops when no pair is left.

**A worked example.** These cuts follow the vocabulary and the pair list inside this model file. The dot `·` marks a space at the start of a token. The chat template (below) is not counted here.

| Text | Characters | Characters / 4, rounded up | Tokens | Cut |
|---|---:|---:|---:|---|
| `The queue is full.` | 18 | 5 | 5 | The, ·queue, ·is, ·full, . |
| `Unbelievable queueing!` | 22 | 6 | 6 | Un, belie, vable, ·queue, ing, ! |
| `Donaudampfschifffahrtsgesellschaft` | 34 | 9 | 13 | D, ona, ud, amp, fs, ch, if, ff, ah, rt, sg, es, ellschaft |
| `Order 2026-12-31: 1117320736 bytes` | 34 | 9 | 25 | every digit is its own token |

Plain English fits the rule of four. The last row needs almost three times the estimate.

**Why it matters here.** The rule `short` sorts by prompt size. A wrong size gives a wrong order. So the gateway now asks the model's own tokenizer. The model also reads a **chat template** around your text, which marks who is speaking. The function `countTokens` measures that extra part once and adds it to each count.

**Check the limit by hand.** A place has 4,096 tokens for prompt and answer together. The answer limit is 256. The adapter keeps 8 free. So the longest prompt is 4,096 - 256 - 8 = 3,832 tokens. A longer one is refused with `prompt_too_long`.

**Where it lives.** `llama-worker.js`: `countTokens` and `roomFor`. `runtime/api-v1.js`: function `measured`. If the tokenizer cannot be asked, the gateway falls back to characters / 4. The field `sizeSource` of a job says which one was used.

**Check yourself.** Two prompts have 2,000 characters each. One is a story, one is a table of numbers. Which one is longer for the model?

## 6. Prefill against decode: two different limits

**An everyday picture.** A library has a slow lift. Every question needs all the books. Reading a prompt is like answering 500 questions with one delivery. Writing is like getting one question at a time, because each depends on the last answer. So all the books come up again for every single one.

**The proper names.**

- **Compute** is how many sums the chip can do per second.
- **Memory bandwidth** is how many bytes per second can travel from memory to the chip.
- **Prefill** (reading) handles many tokens with one pass over the weights. The sums take the time. It is mostly **compute-bound**.
- **Decode** (writing) makes one pass over the weights for each token. Few sums, many bytes. It is mostly **memory-bound**.

**Check the upper bound by hand** (estimate). Apple gives 100 GB per second for the memory of the M3. To write one token the chip reads nearly all weights. It does not need the whole input table of words, 131 MB, only one row of it. That leaves about 0.98 GB.

100 GB per second / 0.98 GB per token = **about 102 tokens per second at most, for one answer.**

This is a ceiling, not a forecast. It ignores the sums and the notes from chapter 7.

**What was measured (Low Power Mode).** Writing alone ran at 18 to 27 tokens per second, about a quarter of the ceiling or less. Reading ran at about 275 tokens per second. It wandered between 200 and 480.

Now compare 275 with 102. Reading was faster than the ceiling for one token per pass. That is only possible because many prompt tokens share one pass.

**Where it lives.** `real/characterize.mjs`, parts `read` and `write`.

**Check yourself.** A model file is half as large. What happens to the ceiling for writing?

## 7. Attention and the KV cache in numbers

**An everyday picture.** You answer a long letter. For each new word you ask what was said that matters now. You do not read everything again. You look at small cards. The front of a card says what it is about. The back says what it means.

**The proper names.** **Attention** is this looking back. Each token makes three lists of numbers. The **query** says what it is looking for. The **key** is the front of its card. The **value** is the back. The model compares the query with all earlier keys and gets a share for each. It then mixes the values by these shares. The **KV cache** keeps the cards, so they are made only once.

**Attention by hand** (practice numbers). Three earlier tokens get the shares 0.7, 0.2 and 0.1. Their values are 10, 20 and 40. The result is 0.7 × 10 + 0.2 × 20 + 0.1 × 40 = 15.

**The memory for this model.** It has 28 layers. Each layer keeps 2 heads of keys and 2 heads of values. A head has 128 numbers. Each number takes 16 bits, which is 2 bytes.

- One token: 28 layers × 2 kinds × 2 heads × 128 numbers × 2 bytes = 28,672 bytes, or about **28.7 KB**.
- One place of 4,096 tokens: 4,096 × 28,672 = 117,440,512 bytes, or about **117 MB**.
- Four places: about 470 MB.

The model has 12 query heads but only 2 for keys and values. Several query heads share one set of cards. This is **grouped-query attention**. With 12 sets the cache would be six times larger.

**Why long chats write more slowly.** The cards must be read for every new token as well. In Low Power Mode, writing took place at 27.1 tokens per second after a prompt of 64 tokens. After 3,400 tokens it was 18.8. The cards of 3,400 tokens are 97 MB, about a tenth of the weights. So their size alone does not explain the whole drop.

**Where it lives.** `serverArgs` in `runtime/llama-server.js` sets the context size to places × tokens per place. The option `--no-kv-unified` gives each place its own fixed share.

**Check yourself.** A request has a prompt of 1,000 tokens and an answer of 200. How much memory do its notes use?

## 8. Prefix caching, and why it was switched off

**An everyday picture.** A teacher marks thirty essays that start with the same page. She reads that page once, not thirty times.

**The proper name.** With **prefix caching** the server keeps the notes of an earlier prompt. If a new prompt begins with the same tokens, it reads only the rest. A changed first word makes all later notes useless.

**What was measured (Low Power Mode).** The same prompt of 1,527 tokens was sent three times.

| Cache | First text, 1st time | 2nd | 3rd |
|---|---:|---:|---:|
| on | 3,080 ms | 30 ms | 37 ms |
| off | 3,148 ms | 3,120 ms | 3,120 ms |

The second time, 1,526 tokens came from the cache. That is about a hundred times faster.

**Why it was off for the comparison.** With the cache, the cost of a request depends on what ran before it. A rule changes what runs before it. So the rule would change the order and also the work. Then you cannot say which of the two helped. For everyday use the cache is good.

**Where it lives.** `--cache-ram 0 --no-cache-prompt` in `serverArgs`, and `cache_prompt: false` in each request. The field `cachedTokens` of a job shows what came from the cache.

**Check yourself.** Two prompts end with the same 1,000 tokens but start differently. Does prefix caching help?

## 9. Four at once: more together, slower each

[Chapter 14 of LEARN.md](../LEARN.md#14-continuous-batching-and-the-kv-cache) explains continuous batching. Here is what this machine did.

**An everyday picture.** A bus is slower than a car, because it stops for everybody. But it brings more people across town per hour.

**The proper names.**

- **Throughput** is the work finished per second by the whole machine.
- **Latency** is the time one person waits.
- **Time to first token** is the wait until the answer begins. **Time per token** is the gap between tokens after that.

**What was measured (Low Power Mode).** Eight requests, each with about 400 prompt tokens and exactly 96 answer tokens.

| Working at once | Tokens per second, all together | First text | Gap between tokens | One request finished | All eight finished | Longest gap |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 24.0 | 808 ms | 32.5 ms | 3.9 s | 31.9 s | 76 ms |
| 2 | 30.3 | 1,572 ms | 48.1 ms | 6.2 s | 25.3 s | 121 ms |
| 4 | 50.6 | 3,075 ms | 46.7 ms | 7.6 s | 15.2 s | 873 ms |

**Check it by hand.**

- Throughput: 50.6 / 24.0 = 2.1 times as much.
- Each answer: 46.7 / 32.5 = 1.4 times slower between tokens.
- Each request: 7.6 / 3.9 = about twice as long from sending to the end.

**Why more together.** Writing is bound by memory. One pass over the weights gives one token to every answer in the batch. The expensive trip to memory is shared. **Why slower for each.** Every answer still adds its own sums and its own notes to read.

**Why concurrency can hurt.** Look at the last column. With four at once, the longest gap in a run was 873 ms (the middle one of three runs). The likely reason: a new prompt arrives, the model reads it, and the answers that are being written wait. Somebody sees the text freeze. At 3.6 ms per token, a prompt of 1,000 tokens would freeze the others for about 3.6 seconds, if it is read in one go (estimate). Large servers cut long prompts into pieces and write between them. This is called **chunked prefill**.

The first text also came after 3.1 seconds instead of 0.8, because the places share the reading. But be careful. With one at a time, the other requests were still waiting outside, and that wait is not in the 0.8. A fair comparison counts from arrival. The side study does this.

**Where it lives.** `real/characterize.mjs`, part `together`. The simulator uses the same idea in `sim/index.mjs`: a step costs `stepBaseMs` plus `stepPerSeqMs` for each answer, plus the time to read new prompts.

**Check yourself.** With four at once, why does the machine not reach four times the throughput?

## 10. The hidden second queue

**An everyday picture.** A doctor's receptionist calls patients in order of need. But behind her door is a second room, served in order of entry. If she sends ten people in at once, her careful order no longer counts.

**The proper names.** llama.cpp has a fixed number of **places**, which it calls slots. A request beyond that number waits inside the model server, first come first served. That is the **hidden queue**. No rule of FirstToken can see it or change it.

**What was measured (Low Power Mode).** Four requests went directly to a server with two places.

| Request | 1 | 2 | 3 | 4 |
|---|---:|---:|---:|---:|
| First text | 255 ms | 453 ms | 4,969 ms | 5,188 ms |

The server itself reported two requests in work and two put off.

**Check the harm by hand** (practice numbers). One place, three jobs of 9, 1 and 1 seconds, all sent through at once in that order. The waits are 0, 9 and 10 seconds. If the gateway sends one job at a time, shortest first, the waits are 0, 1 and 2 seconds.

**The repair.** The number of workers may never be larger than the number of places. The gateway asks the server how many places it has and refuses a larger setting with `too_many_workers`.

**Where it lives.** `maxParallel` in `llama-worker.js`, checked in `checkConfigure` in `queue.js` and at the start in `serve.js`.

**Check yourself.** Is it a problem to have more places than workers?

## 11. Streaming: is one chunk one token?

[Chapter 16 of LEARN.md](../LEARN.md#16-server-sent-events) explains server-sent events. Here they are used twice: from the model server to the gateway, and from the gateway to the page.

**An everyday picture.** A friend dictates a phone number. Usually you hear one digit per breath. Sometimes two come together. To know how many digits there are, count digits, not breaths.

**The proper names.** The answer arrives in **chunks**. Each is a line that starts with `data:`. The last one says `[DONE]`. It is easy to assume that a chunk is a token.

**What was measured (Low Power Mode).** The server sends its own token counter with each chunk. In 97.2% of the chunks, the counter had gone up by exactly one. So the assumption was checked, and it is nearly true, but not always. A likely reason for the rest: a token can hold only part of a character, and the server waits until the character is complete.

So the project takes the number of tokens from the server's counter.

**Check it by hand** (practice numbers). First text at 1,000 ms, last text at 5,000 ms, 101 tokens in 98 chunks. There are 100 gaps between tokens. Time per token is 4,000 / 100 = 40 ms. With chunks you would get 4,000 / 97 = 41.2 ms, which is wrong.

**Where it lives.** `createLineParser` in `runtime/upstream.js`, `createEventParser` in `llama-worker.js`, and `tpotMs` in `queue.js`.

**Check yourself.** The connection closes and no `[DONE]` has arrived. Is the answer complete?

## 12. Temperature 0, and why answers can still differ

**An everyday picture.** You always order the dish with the best rating. But two dishes have 4.70 and 4.70001. A tiny rounding error changes which one is "best".

**The proper names.** The model gives every possible next token a score. **Temperature** says how much chance is allowed in the choice. With temperature 0 the highest score always wins. This is **greedy decoding**.

**Why it can still differ.** Computers round after each sum. So the order of additions can change the last digits. You can check it in Node: `(0.1 + 0.2) + 0.3` gives 0.6000000000000001, and `0.1 + (0.2 + 0.3)` gives 0.6. A request that shares its batch with others may be calculated in another order or with another routine. If two scores are almost equal, the winner can change. Every later token then builds on a different text.

**Why the experiment cares.** Rules change who shares a batch with whom. If one rule got shorter answers by luck, it would look faster. So every run stores a short hash of each answer. The analysis reports the share of identical answers, and the mean difference in length.

**Where it lives.** Defaults `temperature: 0, seed: 1` in `llama-worker.js`. The hash is made in `runOnce` in `real/run.mjs`. The comparison is `sameAnswers` in `real/analyze.mjs`.

**Check yourself.** Two rules give answers of different length for the same prompt. Why must the report say so?

## 13. Low Power Mode: a lesson in controlling conditions

**An everyday picture.** You time two runners. The first runs on a dry track, the second in the rain. You have measured the weather.

**What happened.** The first hardware test ran on battery with Low Power Mode on. This setting slows the chip to save energy. Then the setting was switched off. The old results were not deleted and not mixed in. They got a file name that says what they are, and every run now records the power state.

**What was measured.** The same tests in both states:

| | Low Power Mode | Normal power | Normal is faster by |
|---|---:|---:|---:|
| Reading, tokens per second | 275 | 824 | 3.0 times |
| One at a time: tokens per second | 24.0 | 52.0 | 2.2 times |
| Two at once, all together | 30.3 | 75.2 | 2.5 times |
| Four at once, all together | 50.6 | 110 | 2.2 times |
| Gap between tokens, one at a time | 32.5 ms | 13.6 ms | 2.4 times |
| Gap between tokens, four at once | 46.7 ms | 19.3 ms | 2.4 times |

Reading gained more than writing. That fits chapter 6: reading is bound by sums, and the chip now does its sums faster. Writing is bound more by memory. So "the computer is three times faster" would be wrong for writing. The lessons of the other chapters hold in both states, the numbers do not.

**The proper names.** A **confounder** is something that changes together with the thing you compare. Then you cannot tell which one caused the effect. To **control** a condition is to keep it fixed. If you cannot, record it.

**Check it by hand** (practice numbers). Arrival order runs first, at half speed, and takes 20 seconds. Shortest first runs at full speed and takes 9. It looks 55% better. At equal speed, arrival order would have taken 10 seconds. The real gain is 10%.

**How the project deals with it.**

- A switch of Low Power Mode during the experiment throws away the current run and stops the program.
- The calibration must come from the same power mode as the runs.
- The order of the rules changes from trial to trial, so slow drift favours nobody.
- Writing speed is compared by rule and by place in the trial. It should be flat.

**Where it lives.** `powerState` in `real/system.mjs`, the checks in `real/run.mjs`, and `drift` in `real/analyze.mjs`.

**Check yourself.** The room gets warmer during three hours. Which part of the design protects the comparison?

## 14. From request to answer

**An everyday picture.** A parcel gets a stamp at every station. When it is late, the stamps show where it stood.

This diagram follows one job. The notes name its timing marks.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as runtime/api-v1.js
    participant Q as queue.js
    participant W as llama-worker.js and runtime/upstream.js
    participant M as llama-server
    C->>A: POST /v1/jobs with the prompt
    Note over A: received
    A->>W: countTokens(prompt)
    W->>M: POST /tokenize
    M-->>W: tokens
    A->>Q: submit, the clock of the job starts at 0
    A-->>C: 202 and the job id
    C->>A: GET /v1/jobs/ID/stream
    Note over Q: the job waits until a worker is free
    Note over Q: decided, the rule picks this job
    Note over Q: dispatched, a worker starts it
    Q->>W: run(job)
    W->>M: POST /v1/chat/completions
    M-->>W: status 200
    Note over W: headers
    M-->>W: progress of the prompt
    Note over W: reading
    M-->>W: first text that is not blank
    Note over W: firstText
    W-->>C: text, passed on by the queue and the gateway
    M-->>W: more text, then DONE
    Note over W: generated
    M-->>W: connection closed
    Note over Q: released, the worker is free again
```

All marks are milliseconds after the job entered the queue. `queue.js` stores all of them. The table shows which file notices the moment.

| Mark | Moment | Noticed in |
|---|---|---|
| `received` | The request reached the gateway. Zero or negative, because it is before the queue | `runtime/api-v1.js` |
| `decided` | The rule picked this job | `queue.js`, `take` inside `pump` |
| `dispatched` | A worker started it | `queue.js`, `start` |
| `headers` | The model server answered with status 200 | `runtime/upstream.js` |
| `reading` | The first report about reading the prompt | `llama-worker.js` |
| `firstText` | The first text that is not blank. In the job it is the field `firstTextMs` | `runtime/upstream.js` passes on the text, `queue.js` checks that it is not blank |
| `generated` | The model server said that it was done | `llama-worker.js`, on `[DONE]` |
| `released` | The call has ended and the worker is free | `runtime/slots.js` settles, `queue.js` writes it down |

**Check it by hand** (practice numbers). The marks are received -6, decided 4,000, dispatched 4,000, headers 4,003, reading 4,010, firstText 5,100, generated 9,000, released 9,002.

- Waiting: 4,000 ms. This is the part that the rule changes directly.
- From handing over to first text: 1,100 ms.
- Writing: 3,900 ms.

`headers` can reveal a hidden queue. In the test of chapter 10, the third request got its headers only after 4,693 ms.

The main measure of the experiment is not in this table. The client measures it on its own clock, from sending to the first visible text over HTTP. That is what a person would feel.

**Check yourself.** A job has dispatched 50 and firstText 9,000, with a prompt of 60 tokens. Where would you look?

## 15. How the experiment works

**An everyday picture.** You want to know whether a new route to work is faster. One day proves nothing. Try both on the same days, take turns with which goes first, and look at the difference per day.

**Trials and pairing.** A **trial** is one draw of prompts and arrival times from a seed. Every rule serves the same trial. This is pairing, as in [chapter 13 of LEARN.md](../LEARN.md#13-simulation-versus-measurement). The main study plans 32 requests per trial and four workers. It has 8 trials at overload, 8 at busy, 4 bursts and 4 at light load.

**Load by hand** (practice numbers). The prompts of a trial mean 240 seconds of work, by the estimate from the calibration. Four workers need 240 / 4 = 60 seconds. For a load of 1.3, all requests must arrive within 60 / 1.3 = 46 seconds. For a load of 0.5 they get 120 seconds.

**The order of the rules.** If one rule always ran first, it would always get the coolest machine. A **Williams square** prevents this. For four rules 0 to 3:

| Trial | 1st | 2nd | 3rd | 4th |
|---|---:|---:|---:|---:|
| 1 | 0 | 1 | 3 | 2 |
| 2 | 1 | 2 | 0 | 3 |
| 3 | 2 | 3 | 1 | 0 |
| 4 | 3 | 0 | 2 | 1 |

Look at the columns: each rule is once in every place. Look at the neighbours: each rule comes exactly once directly after each other rule. So trials should come in fours.

**Why requests are not independent.** One long prompt blocks ten people for eight seconds. You see ten bad times, but there was one cause. If you count ten pieces of evidence, you feel far too sure. So the unit is the trial. The main study would have 256 requests per rule at overload, but only 8 independent differences.

**The t interval by hand** (practice numbers). Four trials give these differences between shortest first and arrival order, in seconds: -2, -3, -1, -2.

1. The mean is -8 / 4 = -2.
2. The distances from the mean are 0, -1, 1, 0. Their squares add up to 2.
3. The standard deviation is the root of 2 / (4 - 1), which is 0.816.
4. The standard error is 0.816 / root of 4 = 0.408.
5. For four trials, Student's t is 3.182. The half width is 3.182 × 0.408 = 1.30.
6. The interval goes from -3.30 to -0.70.

Zero is outside. The rule is called sooner. The factor is large because four values say little about the spread. For eight trials it is 2.365.

**What "undecided" means.** Now take the differences -4, +1, -3, +2. The mean is -1, which looks like a gain. But the interval goes from -5.7 to +3.7. The data fit a large gain and also a loss. The honest word is **undecided**. It does not mean "no difference". For that, the whole interval must lie within 10% of the mean for arrival order. If that mean is 20 seconds, an interval from -0.5 to +0.8 means "no difference that matters".

**Rules written in advance.** The protocol was written before any comparison. It names two tests: shortest prompt first against arrival order, at overload and at busy load. All other intervals only describe. If you look at twenty intervals, one can miss zero by chance.

**Where it lives.** `real/run.mjs`: `makeTrial`, `schedule` and `SQUARE`. `real/analyze.mjs`: `pairedInterval` and the verdict in `analyse`.

**Check yourself.** Three trials give differences of -1, -1 and -1. What is the interval, and why should you still be careful?

## 16. Calibration, and testing on other prompts

**An everyday picture.** A tailor takes your measurements and makes a jacket. You must put it on and move before you know that it fits.

**The proper names.** **Calibration** finds the numbers of this machine for the simulator: a fixed overhead, the cost of reading a token, and the cost of writing a token. With four workers it also finds the cost of a shared step. **Overfitting** means that a model fits the examples it was made from, and fails on new ones.

**Check it by hand** (practice numbers). A prompt of 100 tokens shows its first text after 500 ms. A prompt of 1,100 tokens needs 4,100 ms.

- Reading: (4,100 - 500) / (1,100 - 100) = 3.6 ms per token.
- Overhead: 500 - 100 × 3.6 = 140 ms.
- Forecast for 600 tokens: 140 + 600 × 3.6 = 2,300 ms.

The line passes exactly through its own two points. That is no success. Only a third prompt can test it. If it takes 2,500 ms, the error is 200 ms, or 8%.

**Which prompts do what.**

| Group | Prompts | Used for |
|---|---:|---|
| Calibration | 32 | Find the speeds |
| Development | 30 | Choose the credit of the rule `aging`. Warm up |
| Validation | 30 | Test the simulator before the comparison |
| Evaluation | 100 | Compare the rules. Test the simulator again |

The simulator counts as useful if two things hold. It ranks the rules as measured wherever the measured difference is clear. And its mean time per condition is within 15%.

**An honest limit.** The simulator is told the measured answer lengths, because it must know how long the machine is busy. The simulated rules do not see them. So this tests the model of the machine and the queue, not a forecast of what the language model will write.

**Where it lives.** `real/calibrate.mjs`, and `serverFrom` and `simulateRun` in `real/simulate.mjs`.

**Check yourself.** Why is it not enough that the line fits the calibration prompts?

## 17. Common misconceptions

| People say | What is true |
|---|---|
| "4-bit means half a byte per parameter, so the file is 0.77 GB" | Scales, finer tables and a second word table make it 1.12 GB |
| "One token is four characters" | Roughly, for plain English. For numbers it can be one or two characters |
| "One chunk is one token" | True for 97.2% of the chunks in the test. Count with the server's counter |
| "Twice the tokens per second means that everybody is served twice as fast" | Together twice as many. Each answer came more slowly |
| "More workers are always better" | Beyond the number of places they only fill a hidden queue. Before that they slow each other down |
| "Temperature 0 always gives the same answer" | Nearly. Rounding in another batch can change a close choice |
| "256 requests are 256 measurements" | They share queues. The trials count |
| "Undecided means that there is no effect" | It means that the data cannot tell |
| "An interval that excludes zero proves the effect everywhere" | It speaks for this machine, this model and these prompts |

## Reading the results of the experiment

This part reads the finished study in [research/REAL_MODEL.md](../research/REAL_MODEL.md) with the tools from this guide. 2,816 requests, all answered. Four levels of demand.

**Step 1. Look at the mean under overload.** Arrival order: 7.98 s until the first text. Shortest first: 5.40 s. The difference is 2.58 s, and 2.58 / 7.98 = 32%.

**Step 2. Ask how sure that is.** The unit is the trial, and there were 8. The 95% interval is 1.14 to 4.01 s. Zero is not inside, so the conclusion is "sooner". But the real size may well be half of 2.58 s, or one and a half times as much. Say the interval, not only the 32%.

**Step 3. Ask who pays.** The mean hides this. Look at the longest wait in each run: it grew by 17.0 s (9.5 to 24.4). One request was overtaken 24 times. With a limit of 3 overtakes, the longest wait changed by 0.9 s, with an interval from -1.4 to 3.1. Zero is inside, so a growth is not shown. It is not excluded either: the longest wait rose in 6 of the 8 trials. Now compare the two rules directly. With the limit, the longest wait is 16.1 s shorter than with shortest first (7.3 to 24.9). That is clear. A direct comparison often answers more than two comparisons with a third.

**Step 4. Weigh it.** The limit still saves 1.77 s of the 2.58 s, which is 69%. You give up a third of the gain and avoid most of the long waits. For a small machine that seems a good bargain. This is a judgement made after seeing the results, not a measurement.

**Step 5. Look at what was not decided.**

| Demand | What came out | Why it is undecided |
|---|---|---|
| Busy, 0.9 | All rules 0.3 to 0.5 s sooner | The intervals include zero |
| Everybody at once | Two rules clearly sooner over all 4 trials | In 3 of the 4 trials the machine wrote more than 25% slower for one rule than for another. The plan said that such a result must survive without those trials. One trial is left, and one trial has no interval |
| Light, 0.5 | 0.04 s | There is almost never a queue |

The second row is the most instructive. The result looked good, and the rule against it had been written down before anybody saw it. Without that rule, it would have been tempting to report it.

**Step 6. Ask whether something else explains it.** The charger was unplugged in the middle of the study. Does that spoil the comparison? Every trial runs all rules one after the other, and only one trial was split by the change. In the overload trials on mains, shortest first saved 3.2 to 6.0 s, on battery 0.4 to 2.6 s. The direction is the same. The size differs, but be careful with the reason. The trials on mains also had other prompts and other arrival times. The simulator, whose speed never changes, shows a difference between these trials as well. So the power state may have contributed, and this study cannot say how much. Here the draw of the trial is a confounder (chapter 13).

**Step 7. Test the simulator.** The promise before measuring: every mean within 15%, and the right order wherever the difference is clear.

- Direction: right in 10 of 10 clear pairs. Rules that lie close together sometimes swapped places.
- Means: 10 of 14 within 15%. The worst was 24% too low.

So the test is **failed**, although every clear difference had the right direction. The simulator can tell which rule to try. It cannot promise a time. On the validation prompts it had been closer, 13% mean error against 20% here. Only new data showed the difference, and that is why chapter 16 keeps them apart.

**Rule or machine?** A side study answers this for a burst of 24 requests, 4 trials. In arrival order and one at a time, the first text came after 40.0 s in the mean. The rule alone brought it to 31.2 s. Four at a time alone brought it to 17.8 s. Both together brought it to 12.5 s. So serve several at once first, and then choose the rule. Four at a time still means one model on one laptop: it works on four requests in the same step. One weakness: all runs with one place were made first. A better plan would alternate them, as the main study alternates the rules.

**Three sentences that you can defend:**

1. "On my laptop, when demand was 1.3 times what it could serve, shortest first brought the first word 2.6 s sooner on average, with an interval from 1.1 to 4.0 s."
2. "The price was a much longer worst wait, and a limit of three overtakes avoided most of it."
3. "At normal demand I could not decide it, and my simulator missed the accuracy that I had set beforehand."

## Answers

The numbers are the chapters.

1. 7 billion × 2 bytes = 14 GB.
2. The scales need space, some tables use more than 6 bits, and the word table is stored twice.
3. It adds almost 1 GB on a machine that is already swapping, and it has more bytes to read for each token.
4. The system still has the file in its file cache.
5. Probably the table, because each digit is its own token.
6. It doubles, because half as many bytes travel for each token.
7. 1,200 × 28.7 KB = about 34 MB.
8. No. Only an equal beginning helps.
9. Only the trip to memory is shared. Each answer adds its own sums and notes, and the reading of prompts still takes its time.
10. No. The extra places stay empty and cost some memory.
11. No. The job fails with `truncated_stream`.
12. Shorter answers free a worker sooner. That would look like an effect of the rule.
13. The changing order of the rules, and the check of writing speed by place in the trial.
14. Between the gateway and the model server. A short prompt should not take nine seconds to read. Look at `headers`. If it is late, the request probably waited inside the server. If it is early, the reading may have been held up by other work.
15. The spread is 0, so the interval is exactly -1 to -1. Three equal values can be luck, and three trials say little about the true spread.
16. The numbers were chosen to fit those prompts. Only new prompts show whether the line works in general.

## Interview questions

The last seven are the ones an experienced engineer uses to test you. The answers say "I" for the project. Say it only where it is true of you, and read question 15 first.

**1. What did adding a real model change in the project?**
Before, the speeds were assumed and the worker was a stand-in. Now the gateway sends real prompts to a language model on my laptop and streams real answers. I measured reading and writing speed, the effect of batching, and the hidden queue. The scheduler stayed the same. The adapter, the measurements and the experiment around it are new.

**2. Why does writing need memory bandwidth, and reading compute?**
To write one token the chip must pass over almost all weights, about 1 GB, for few sums. The next token cannot start before this one is known. So the bytes take the time. A prompt is known in advance, so hundreds of tokens can share one pass over the weights. Then the sums take the time. On an M3 with 100 GB per second, my estimate for the ceiling of one answer is about 100 tokens per second.

**3. How much memory does one request need?**
The notes take 28 layers × 2 × 2 heads × 128 numbers × 2 bytes. That is about 28.7 KB per token. A place with 4,096 tokens takes about 117 MB. I reserve it in full for each place. The weights, 1.12 GB, are there once for everybody.

**4. Why did four at once give only twice the tokens per second?**
The pass over the weights is shared, but each answer adds its own sums and its own notes. Reading prompts also takes time in which nobody writes. In Low Power Mode I measured 50.6 tokens per second against 24.0. Each answer had gaps of 46.7 ms instead of 32.5. So the machine did more, and each person got text more slowly.

**5. Which number would you show to a user, and which to an operator?**
The user feels the time to the first text and then the pace of the text. The operator pays for the machine and looks at tokens per second and how many requests are on time. A larger batch raises throughput and slows each answer, so I report both.

**6. How do you know when a request really started and ended?**
Each job has marks for received, decided, dispatched, headers, reading, first text, generated and released. The model server also reports its own times for reading and writing. For the main measure I use neither. The client takes the time from sending to the first visible text over HTTP. The other marks explain why that number is large or small.

**7. What happens if the prompt does not fit?**
The gateway counts the tokens with the model's own tokenizer, chat template included. It adds the answer limit and a reserve of 8 tokens. If that is more than the 4,096 tokens of a place, it answers 400 with `prompt_too_long`. The request never enters the queue.

**8. Why did you quantize the model?**
I used the official 4-bit file. In 16-bit the weights need about 3.1 GB, and the laptop has 8 GB and already swaps. The file has 1.12 GB. It also writes faster, because fewer bytes travel per token. The price is some rounding in the weights. I did not measure the loss of quality, so I make no claim about it.

**9. The model server has its own scheduler. Are you sure that yours decides anything?**
I tested that. I sent four requests to a server with two places. Two of them waited about five seconds inside it, in arrival order. So the gateway now refuses more workers than places, and every waiting request stays in my queue. I also switched off shared note memory, because the server could otherwise pause a request by itself. The server still decides how reading and writing are mixed inside a batch, and I do not control that.

**10. Why llama.cpp and not Ollama or vLLM?**
llama.cpp was already installed. It reports the progress of reading, exact token counts and its own times. It also lets me switch off the prompt cache and the shared memory, which would disturb the comparison. There is an adapter for Ollama, but it has never run against a real one. vLLM is made mainly for servers with large GPUs, and it can already order requests by priority. On such a server I would first ask whether its own scheduler is enough.

**11. Only eight trials? That is very few.**
Yes, and the interval says so. For eight trials the factor is 2.365 instead of 1.96, so the interval is wider. Pairing helps, because every rule serves the same prompts at the same times. I could write "256 requests" instead, but they share queues and are not independent. The plan already takes about three hours on one laptop. If eight trials cannot decide a question, the result is "undecided", and I report that.

**12. Is prompt length a good predictor of the work?**
It is a good predictor of reading time, and a weak one of the whole. A place is held for reading and writing. In Low Power Mode, 1,000 prompt tokens cost about 3.7 seconds. An answer of 256 tokens at 32.5 ms costs about 8.3 seconds. So a short question with a long answer can be the bigger job. The rule still has one advantage: the prompt length is known on arrival, and the answer length is not.

**13. In production everybody uses a prefix cache. What happens to your results then?**
They cannot simply be transferred. With a cache, the cost of a prompt is the part that is not cached, so its length is the wrong size to sort by. A good rule would use the remaining tokens. It might also run requests with the same beginning one after another. That creates a new fairness problem, because one popular beginning could stay in front. I switched the cache off to change only one thing at a time.

**14. What would change on a GPU server?**
Reading would be much faster, and dozens of answers could share a batch. The limit would then often be the memory for notes, not the number of places. Such servers also cut long prompts into pieces, so one prompt blocks the others less. I would expect the order to matter less at the same load, but that is a guess until it is measured. The method carries over: calibrate, test on other prompts, compare in pairs. The numbers do not.

**15. What did the AI agents do, and what did you do?**
Say this honestly and in your own words. AI coding agents wrote most of the code, the measurements, the analysis and the documents, including this guide. Then name your own part, and only what is true: *[write here which goals you set, which decisions you made, what you checked by hand, what you changed, and what you would do differently]*. Offer to open any file and explain it. If you cannot explain a part yet, say so and do not claim it.
