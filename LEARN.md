# Learn FirstToken from the beginning

This guide teaches the whole system from first principles. You need no background in language models or in queues. Each idea starts with an everyday situation. Then it gets its proper name. Then you see where it lives in the code.

Read the chapters in order the first time, because later chapters use words from earlier ones. Each chapter ends with questions. The answers are at the end of the file.

**The project in four sentences.** Many people ask a language model for help at the same moment. Only a few can be served at once, so the rest wait. FirstToken decides who goes next. Then it measures what that choice cost everyone else.

**Four kinds of evidence.** The project keeps these apart, and so should you when you explain it.

| Kind | What happens | What it can show |
|---|---|---|
| Simulated | A program calculates when each request would start and finish, using assumed speeds. Nobody really waits. | How rules compare when everything else is equal |
| Simulated, calibrated | The same kind of program, with speeds fitted to a real model on one laptop. Nobody really waits. | What to expect on that machine with that model, as far as it was tested against measured times |
| Measured with a synthetic worker | The server really receives requests, really queues them and reads a real clock. The worker is a stand-in that waits for a planned time and returns text marked as mock. | Whether the queue, the limits and the failure handling behave as designed |
| Measured with a real model | A small language model on one laptop reads real prompts and writes real answers. | How long that model really takes on that machine, and whether a rule still helps there |

This guide is mostly about the simulation and the synthetic worker. [The sequel, LEARN_REAL_MODEL.md](docs/LEARN_REAL_MODEL.md), is about the real model. Some things are still not verified. The container has only been built and started by GitHub's test machine.

Commands in this guide run from the project folder with Node 22. They need no installation.

## 1. What a language model does when it answers

**An everyday picture.** You phone a friend and ask for a reply to a ten-page report. First there is silence while your friend reads. Then the reply comes, one word at a time. You relax at the first word. You now know that your friend is there and has begun.

**The proper names.**

- A **token** is a small piece of text, often a short word or part of a longer one. Models read and write tokens, not letters. English text has very roughly four characters per token.
- The **prompt** is the text you send. Its size is the number of **input tokens**.
- The size of the answer is the number of **output tokens**.
- **Prefill** is the reading stage. The model processes the whole prompt before it writes anything.
- **Decode** is the writing stage. The model writes one token, looks at everything so far, and writes the next one. It cannot write the tenth token before the ninth, because the tenth depends on the ninth.
- **Time to first token** is the time from sending the request to seeing the first piece of the answer. The project is named after it.

**Check it by hand.** The project assumes a worker that reads 12,000 input tokens per second and writes 100 output tokens per second. Take a prompt of 6,000 tokens and an answer of 20 tokens.

1. Reading takes 6,000 / 12,000 = 0.5 seconds, which is 500 ms (milliseconds, thousandths of a second).
2. Writing one token takes 1 / 100 of a second, which is 10 ms.
3. The first token appears after 500 + 10 = 510 ms.
4. The other 19 tokens take 190 ms, so the answer is complete after 700 ms.

These speeds are assumptions, not measurements. A real laptop gives very different numbers, as [the sequel](docs/LEARN_REAL_MODEL.md) shows.

**Why the first token gets special attention.** Chat tools show the answer while it is being written. A person who sees text can start reading. A person who sees nothing wonders whether it is broken. So the project counts a request as **on time** when its first token arrives within one second. That limit is a chosen number, not a law.

**Where it lives.** `engine.js`, function `replay`. The line that sets `first` adds the reading time and one output token. The line that sets `finish` adds the remaining tokens. The assumed speeds and the one-second limit are in `defaults` at the top of the same file.

**Check yourself**

1. A prompt has 1,200 tokens and the answer has 50. Nobody else is waiting. When do the first and the last token arrive?
2. Why can the model not write all 50 tokens at the same time?
3. The prompt doubles in size and the answer stays the same. Which part of the total time grows?

## 2. Why requests queue

**An everyday picture.** An office has one coffee machine. One coffee takes one minute. If somebody comes every ten minutes, there is never a line. Then a meeting ends and five people arrive together. One gets coffee at once. The others wait one, two, three and four minutes. The machine is fast enough for the day. It is not fast enough for that moment.

**The proper names.**

- A **worker** is one thing that can serve a request. In the original study each worker serves one request at a time and finishes it before taking another.
- A **queue** is the line of requests that have arrived and not yet started.
- A **burst** is a group of arrivals close together. Bursts cause much of the waiting.
- The **wait** is the time between arrival and start.
- To **dispatch** a request is to hand it to a free worker.
- The **scheduler** is the part that chooses which waiting request is dispatched next. The rule it follows is its **policy**.

Now the time to first token has three parts: the wait, the reading time and one output token. The scheduler cannot change the last two. It can only change the wait.

**Two facts to hold on to.**

*A scheduler creates no capacity.* It cannot make the coffee machine faster. It only decides who waits. If it helps one person, somebody else usually pays.

*A scheduler matters only when at least two requests are waiting.* With one request in the queue, every policy makes the same choice.

**What the scheduler may know.** When a request arrives, the size of its prompt is known, because the text is right there. The size of its answer is not known. Nobody knows it until the model has finished. This one missing fact shapes the whole project. Chapter 10 returns to it.

**The real arrivals.** `data/code.csv` holds 8,819 requests from a Microsoft Azure service used for writing code. They cover a little under one hour. Each row has an arrival time, an input size and an output size. There is no text and no user name. The original study uses the last 1,764 rows.

**Where it lives.** In the live server, `queue.js` accepts requests and hands them to free workers. The choice itself is made in `scheduler/index.mjs`. In the original offline study, `engine.js` does both jobs, in `replay` and `take`.

**Check yourself**

1. Ten requests arrive at the same moment. There is one worker, and each request takes two seconds. How long does the last one wait before it starts?
2. When does the choice of policy make no difference at all?
3. Which important fact about a request is unknown when it arrives?

## 3. Arrival order, and what goes wrong

**An everyday picture.** You stand at a supermarket till with one bottle of water. The person ahead has a full trolley. You wait five minutes to pay for one item. Nobody did anything wrong. The rule is fair in one sense and wasteful in another.

**The proper names.** Serving in arrival order is called **first in, first out**, often shortened to **FIFO**. When a big job at the front delays every small job behind it, that is **head-of-line blocking**.

**Check it by hand.** One worker, with the speeds from chapter 1. Three requests arrive at time 0, in the order A, B, C.

| Request | Input tokens | Output tokens | Reading | Writing | Total work |
|---|---:|---:|---:|---:|---:|
| A | 6,000 | 100 | 500 ms | 1,000 ms | 1,500 ms |
| B | 1,200 | 20 | 100 ms | 200 ms | 300 ms |
| C | 600 | 10 | 50 ms | 100 ms | 150 ms |

In arrival order, with all times in ms:

| Request | Starts | First token | Finishes |
|---|---:|---:|---:|
| A | 0 | 510 | 1,500 |
| B | 1,500 | 1,610 | 1,800 |
| C | 1,800 | 1,860 | 1,950 |

The average time to first token is (510 + 1,610 + 1,860) / 3 = 1,327 ms. Only A is on time. C needed 150 ms of work and waited 1,800 ms for it.

**Why anyone still uses it.** Arrival order has real strengths. It needs no information about the request. Nobody is ever overtaken. Everybody understands it. It is the reference that every other policy in this project is compared with.

**Where it lives.** `scheduler/index.mjs`, policy `fifo`. In `engine.js`, the first line of `take` returns the front of the queue.

**Check yourself**

1. In the example, what would the average time to first token be if the order of arrival had been C, B, A?
2. Name two good properties of arrival order.

## 4. Shortest first

**An everyday picture.** You are at a photocopier with 100 pages. The person behind you has one page. You let them go first. You lose a few seconds. They save several minutes. The total work is the same, but the total waiting is much smaller.

**The proper name.** This is **shortest job first**. The scheduler looks at everyone who waits and picks the one with the least work.

**Check it by hand.** Take the same three requests as in chapter 3. The order becomes C, B, A.

| Request | Starts | First token | Finishes |
|---|---:|---:|---:|
| C | 0 | 60 | 150 |
| B | 150 | 260 | 450 |
| A | 450 | 960 | 1,950 |

The average time to first token is (60 + 260 + 960) / 3 = 427 ms. It was 1,327 ms before. All three requests are now on time.

Notice two things. The last request still finishes at 1,950 ms, so the worker did the same amount of work. And A paid for the improvement: its first token moved from 510 ms to 960 ms.

You can run the same example through the project's own code:

```sh
node -e "
const E = require('./engine');
const rows = [[0,6000,100],[0,1200,20],[0,600,10]];
for (const rule of ['fifo','short'])
  console.log(rule, E.replay(rows, {...E.defaults, workers:1}, rule, {type:'constant', value:13})
    .map(j => ({start: j.start, firstToken: j.ttft, finish: j.finish})));"
```

**Why it works in general.** Look at two neighbours in the line, a big job and a small one. If the big one goes first, the small one waits for the whole big job. If the small one goes first, the big one waits for the whole small job. The second wait is shorter. So every swap that puts a smaller job first lowers the total wait. Keep swapping until nothing improves, and the line is sorted by size. This proof is called an **exchange argument**. It holds for one worker, when all jobs are already waiting, their sizes are known and a started job is never paused.

**What counts as short?** The project has two answers. The policy `short` uses only the prompt size, which is known exactly. The policy `sjf` uses the predicted total work: reading time plus predicted writing time. The second is better in theory. It needs a prediction, and chapter 10 shows how weak predictions are for this traffic.

**What the recorded study shows.** `results/benchmark.json` holds simulated results for the last 1,764 requests of the trace. With four workers, 933 requests got their first token within a second in arrival order. With the shortest prompt first, 1,279 did. That looks like a clear win. The next chapter shows the bill.

**Where it lives.** `scheduler/index.mjs`, policies `short` and `sjf`. The shared function `byKey` walks along the queue and remembers the smallest request.

**Check yourself**

1. Three jobs take 8, 2 and 1 minutes and arrive together in that order. One worker serves them. What is the average wait before starting, in arrival order and with the shortest first?
2. Why does the last job finish at the same time under both rules?
3. A job of 8 minutes stands directly ahead of a job of 2 minutes. How much total waiting does a swap save?

## 5. Why shortest first starves big requests

**An everyday picture.** You want to turn from a side street onto a busy road. Cars on the main road go first. Each one takes only a moment. But they keep coming, and you never move.

**The proper name.** A request **starves** when others keep going ahead of it and nothing in the rule ever stops that.

**Check it by hand.** One worker. A small request arrives at time 0 and starts at once. A big request with 6,000 input tokens arrives at 10 ms. After that, one new small request arrives every 100 ms. Each small request has 600 input tokens and needs 150 ms of work.

- At 150 ms the worker is free. The big request waits, and so does the small one that came at 100 ms. The small one is shorter, so it goes.
- At 300 ms the same thing happens. At 450 ms it happens again.

Small requests arrive faster than one worker can serve them, so one is always waiting. The big request never gets a turn while they keep coming.

| Small requests that follow | Times the big one is overtaken | How long the big one waits |
|---:|---:|---:|
| 20 | 20 | 3,140 ms |
| 40 | 40 | 6,140 ms |

Check the first row: 21 small requests of 150 ms take 3,150 ms, and the big one arrived at 10 ms. In arrival order the big request would have waited 140 ms.

Look at what sets the wait. It is not the size of the big request. It is how long the stream of small requests happens to last. If the stream never ends, the wait never ends.

**When it happens.** Endless starvation needs small requests that can keep every worker busy on their own. When they cannot, a quiet moment comes and the big request gets its turn. That moment can still be a long way off.

**What the recorded study shows.** Call a prompt long when it has at least 4,096 input tokens. The study has 245 of them. In arrival order, 95 of every 100 long prompts had their first token within 11.72 seconds. With the shortest prompt first, that took 21.08 seconds. One request was overtaken 215 times. So 346 more requests were on time, and people with big requests paid for it. Chapter 8 explains how an average hides this.

**Where it lives.** Each waiting request carries a counter called `passed`. The scheduler adds one to it whenever a later arrival is served first.

**Check yourself**

1. In the example, 60 small requests follow the big one. How long does the big one wait?
2. Small requests need 150 ms of work each, and one arrives every 200 ms. Does the big request still wait forever?
3. Why does a better average not prove that a policy is better?

## 6. Bypass limits

**An everyday picture.** You are waiting at a counter. Somebody behind you has one quick question, so you let them go ahead. Then another person asks. You are friendly, but you say: "Three people may go ahead of me. After that it is my turn."

**The proper names.** A **bypass** happens when a later arrival is served before you. The **bypass limit**, also called the **cap**, is the largest number of bypasses that any request has to accept.

**The exact rule.** Each time a worker is free, the scheduler does this:

1. It walks along the line from the oldest request to the newest.
2. It remembers the smallest request it has seen.
3. It stops walking when it meets a request that has used up its bypasses. That request is still considered, but nothing behind it is.
4. It serves the smallest request it saw.
5. Everyone who is older than the served request has now been overtaken once more.

**Check it by hand.** Five requests wait, with a limit of 2. The number after each letter is its bypass count.

| Request | A | B | C | D | E |
|---|---:|---:|---:|---:|---:|
| Input tokens | 6,000 | 1,200 | 600 | 300 | 900 |

| Turn | Waiting | The walk stops at | Served |
|---:|---|---|---|
| 1 | A0 B0 C0 D0 E0 | the end | D, the smallest |
| 2 | A1 B1 C1 E0 | the end | C |
| 3 | A2 B2 E0 | A, which is at its limit | A |
| 4 | B2 E0 | B, which is at its limit | B |
| 5 | E0 | the end | E |

Without a limit the order would be D, C, E, B, A. The limit moved A from last place to third.

**What the limit promises.** Suppose ten requests are waiting when you arrive, and the limit is 3. At most ten earlier requests and three later ones can start before you. So you are at worst the fourteenth to start. This holds for every possible pattern of arrivals.

**What it does not promise.** It does not promise a time. The thirteen requests ahead of you may be slow. A limit counts requests, not minutes.

**The limit is a dial.** With a limit of 0, nobody may be overtaken, and you get arrival order. With a very large limit, you get shortest first. Values in between trade one for the other.

**What the recorded study shows.** Take the starving request from chapter 5 and set the limit to 3. It waits 590 ms, however many small requests follow. On the recorded traffic, the picture is less flattering:

| Rule (simulated, four workers) | On time, of 1,764 | 95 of 100 long prompts served within | Most bypasses |
|---|---:|---:|---:|
| Arrival order | 933 | 11.72 s | 0 |
| Shortest prompt | 1,279 | 21.08 s | 215 |
| Shortest prompt, limit 3 | 964 | 11.77 s | 3 |

The limit protects long prompts almost completely. It also gives back most of the gain. The reason is depth. When many requests wait, most of them reach the limit quickly, and from then on they are served in arrival order. Say this plainly if somebody asks. Protection has a price, and the project measures it.

**Where it lives.** `engine.js`, function `take`: the line with `break` stops the walk. `scheduler/index.mjs` has the same logic in `byKey`, used by the policies `simple` and `guarded`.

**Check yourself**

1. Four requests are waiting when yours arrives. The limit is 3. How many requests can start before yours, at most?
2. The queue holds A (900 tokens), B (100), C (500) and D (50). All bypass counts are 0 and the limit is 1. In which order are they served?
3. Why is a bypass limit not a promise about time?

## 7. Other ways to share a queue

A bypass limit is one answer to starvation. There are others. Each protects somebody and has a weak point.

### Aging

**An everyday picture.** In a waiting room you get one point for every ten minutes you wait. Urgent people still go first, but after some time your points beat theirs.

**The proper name.** With **aging**, the rank of a request improves while it waits.

**Check it by hand.** One simple version subtracts part of the waiting time from the work. Say every second of waiting takes 100 ms off. A big request has 1,500 ms of work and a fresh small one has 150 ms. The gap is 1,350 ms. After 13.5 seconds of waiting the big one has caught up. From then on it beats every new small request.

**What it promises.** Not a number of bypasses, but a time window. Even a request with no work at all could overtake the big one only if it arrived within 15 seconds after it, because 1,500 / 100 = 15.

**Weak point.** Somebody has to choose the rate. Too high gives arrival order. Too low protects nobody in practice.

### Deadlines

**An everyday picture.** You have two letters to post. One must arrive tomorrow, the other next month. You post the urgent one first, whichever you wrote first.

**The proper name.** A **deadline** is the latest acceptable moment. **Earliest deadline first** serves the request whose deadline comes soonest. In this project a deadline is about the first token.

**Check it by hand.** Two jobs of one second each. X must be finished by second 5 and Y by second 1.5. In arrival order X finishes at 1 and Y at 2, which is too late. With the earliest deadline first, Y finishes at 1 and X at 2. Both are fine.

**Weak point.** Too much work makes it fail badly. Take three jobs of two seconds with deadlines at 1.9, 3.9 and 5.9 seconds. They finish at 2, 4 and 6, so all three are late. The first was hopeless from the start. Letting it step aside would have saved the other two. The policy `edf` in this project does that: a request that can no longer make its deadline waits behind those that still can, and gets a turn now and then.

### Priority classes

**An everyday picture.** An ambulance passes the cars at a red light.

**The proper name.** A **priority class** is a number that says how urgent a request is. In this project 0 is the most urgent and 1 is normal. A more urgent class goes first.

**Weak point.** With plain classes, the lower class can starve. So in this project a waiting request moves up one class every five seconds. A second problem stays: if people choose their own class, soon everybody is urgent.

### Fair sharing between customers

**An everyday picture.** One family sends ten people to the buffet line. Another sends one. If each family takes turns, the single guest does not wait behind all ten.

**The proper names.** A **tenant** is one customer that shares the system with others. **Fair queuing** gives each tenant a fair share of the work, not each request. **Weighted** fair queuing lets one tenant have a larger share, for example because it pays for more.

**Check it by hand.** Tenant A sends ten requests of one second each. Just after that, tenant B sends one. In arrival order B waits 10 seconds. If the tenants take turns, B waits 1 second.

**How to measure it.** **Jain's fairness index** is the square of the sum, divided by the number of tenants times the sum of the squares. Shares of 5 and 5 give 100 / (2 × 50) = 1, which is perfectly fair. Shares of 9 and 1 give 100 / (2 × 82) = 0.61.

**Weak point.** It can raise the average wait. And a customer who opens many accounts gets many shares.

### Preemption, and why this system cannot do it with a real model

**An everyday picture.** A cook is making a stew that takes two hours. A guest asks for a glass of water. The cook turns down the heat, pours the water and goes back to the stew.

**The proper names.** **Preemption** means pausing a job that has started and continuing it later. The policy **shortest remaining processing time** always runs the job with the least work left. In theory, with one worker and known sizes, nothing has a lower average time.

**Why it is not available here.** A worker in this project understands two commands: start and cancel. Neither the mock worker, nor the worker for llama.cpp, nor the one for Ollama can pause an answer and continue it later. llama.cpp and Ollama are programs that run language models on your own computer. A cancelled answer is lost, and the work has to be done again. So the policy `srpt` is for the simulator only, and the live server refuses it. Some large serving systems can pause work by saving the model's notes. This project does not claim to.

**The consequence.** A scheduler that cannot pause has to live with its choices. Once a long request has started, it keeps its worker until it ends.

**Where it lives.** `scheduler/index.mjs`, policies `aging`, `edf`, `priority`, `wfq` and `srpt`. `docs/SCHEDULING.md` gives the exact rule of every policy.

**Check yourself**

1. In the aging example, a request has 2,150 ms of work. After how long does it catch up with a fresh request of 150 ms?
2. Why can earliest deadline first make everybody late when there is too much work?
3. What is the difference between cancelling a job and preempting it?

## 8. Why averages mislead, and what p95 means

**An everyday picture.** Your bus is on time on nineteen days and one hour late on the twentieth. The average delay is three minutes. Nobody ever waited three minutes. The average describes a day that never happened.

**The proper names.**

- The **median** is the middle value after sorting. Half of the requests did at least that well.
- **p95** is the value that 95 of every 100 requests stay at or below. The other five are worse. **p99** works the same way with 99.
- The slow end of the list is called the **tail**.

**Check it by hand.** Twenty requests: eighteen wait 1 second and two wait 30 seconds.

- The average is (18 + 60) / 20 = 3.9 seconds.
- The median is 1 second.
- For p95, sort the waits and take position 0.95 × 20 = 19. The nineteenth value is 30 seconds.
- For p90, take position 18. That value is 1 second.

So p90 looks perfect while p95 shows the problem. Always ask which percentile a number is, and how many requests are behind it. With 20 requests, p95 rests on one or two people. A ten-job demo is too small for any percentile.

**Percentiles cannot be averaged.** Server X handles 90 requests in 1 second each. Server Y handles 10 requests in 11 seconds each. Their p95 values are 1 and 11, and the average of those is 6. But in the combined list of 100, position 95 holds 11 seconds. The honest p95 is 11.

**A good overall number can hide a harmed group.** In the recorded study with four workers, serving the shortest prompt first improves the median time to first token from 0.88 to 0.30 seconds. The p95 gets worse, from 12.11 to 14.45 seconds. For long prompts alone it gets much worse, from 11.72 to 21.08 seconds. That is why the project always reports long prompts separately.

**The release gate.** The original study turns this into a decision. A policy passes only if more requests are on time than in arrival order, and none of these three gets more than 5% worse: the p95 of first tokens for long prompts, the p99 of first tokens for everyone, and the p95 of completion times. It is tried under twelve conditions: 2, 4, 6 or 8 workers, with arrivals at half, normal and double speed. Shortest prompt first fails all twelve. With a limit of 3 it passes nine. The 5% is a chosen threshold.

**Where it lives.** `engine.js`: `pct` finds a percentile, `summary` computes the numbers and `gate` applies the rule. `bench.js` runs the twelve conditions.

**Check yourself**

1. Ten waits: nine of 1 second and one of 41 seconds. What are the average, the median, p90 and p95?
2. Why does the project report long prompts separately?
3. Two servers report p95 values of 2 and 4 seconds. Is the p95 of all requests 3 seconds?

## 9. Utilization, and why queues explode near full load

**An everyday picture.** A motorway that is half full flows well. When it is nearly full, one person brakes and the jam lasts an hour. Nothing broke. There was simply no slack left to absorb a small disturbance.

**The proper name.** **Utilization** is the share of time that the workers are busy. You can estimate it:

utilization = arrivals per second × seconds of work per request / number of workers

Two requests per second at 1.5 seconds each bring 3 seconds of work every second. Four workers can do 4. Utilization is 3 / 4 = 75%.

**Little's law.** The average number of requests inside a system equals the arrival rate times the average time each one spends inside. If two requests arrive per second and each stays three seconds, then on average 2 × 3 = 6 are inside. You can turn it around. If you count 12 inside and two arrive per second, each stays 6 seconds. The law needs no assumption about sizes or order. It only needs a system that keeps up, so that what goes in also comes out.

**Why the wait explodes.** Take one worker, random arrivals and random sizes with an average of one second of work. The textbook formula for the average wait is

wait = work × utilization / (1 − utilization)

| Utilization | Average wait before starting |
|---:|---:|
| 50% | 1 s |
| 80% | 4 s |
| 90% | 9 s |
| 95% | 19 s |
| 99% | 99 s |

Going from 50% to 90% does not double the wait. It multiplies it by nine. The part below the line explains it. Only the idle share of the time can work off a backlog. At 90% that is one tenth. At 99% it is one hundredth.

At 100% and above, the queue grows for as long as the load lasts. No policy can fix that. You can add workers, make requests smaller, or refuse some. Chapter 15 covers refusing.

**Averages hide bursts here too.** A system can be 50% busy over an hour and still be overloaded for two minutes. The recorded traffic is bursty, so its queues are worse than the average load suggests.

**What the recorded study shows.** This is the share of requests on time in arrival order, simulated:

| Workers | Arrivals at half speed | Normal speed | Double speed |
|---:|---:|---:|---:|
| 4 | 76.2% | 52.9% | 27.8% |
| 8 | 99.9% | 86.0% | 66.7% |

Doubling the workers helps far more than any change of policy. A scheduler is what you tune after you have chosen how much capacity to buy.

**Where it lives.** `bench.js` varies the workers and the arrival speed. The simulator contract in `docs/INTERFACES.md` lists `utilization` among the reported numbers.

**Check yourself**

1. Five requests arrive per second. Each needs 0.6 seconds of work. There are four workers. What is the utilization?
2. On average ten requests are inside the system, and each stays four seconds. How many arrive per second?
3. Use the formula with two seconds of work and 80% utilization. What is the average wait?

## 10. Predicting output length, and why it is hard here

**An everyday picture.** Try to guess how long a phone call will last from the length of the first question. "What time is it?" and "Why did you leave?" are both short questions. One needs a word. The other may need an hour.

**Why anyone tries.** The scheduler wants to know the total work, and the answer is part of it. At the assumed speeds, reading 1,200 tokens takes 100 ms. Writing 13 tokens takes 130 ms, and writing 240 takes 2,400 ms. The unknown part can be much larger than the known part.

**The proper names.**

- An **estimator** guesses the output size from what is known on arrival.
- The numbers it looks at are its **features**. The original version uses five: the prompt size, the time since the last arrival, how many requests came in the last second, how different this size is from the previous one, and how many recent requests had a similar size.
- The **mean absolute error** is the average distance between guess and truth. Suppose the guess is always 13 and the answers have 10, 13 and 40 tokens. The errors are 3, 0 and 27, so the mean absolute error is 10.

**Three estimators.** The original study compares a constant that always says 13, a small **decision tree** (a list of yes or no questions that ends in a number), and a small **neural network** (layers of weighted sums, adjusted until the guesses fit the training examples). The number 13 is the median answer in the training rows. On the rows used for choosing, the constant won.

**Why it is hard here.** Three reasons, all visible in the data.

1. *The text is missing.* What you ask decides how long the answer is. The recording has only sizes and times.
2. *Prompt size says almost nothing about answer size.* A **rank correlation** runs from −1 to 1. At 1, a bigger prompt always means a bigger answer. At 0, the order tells you nothing. In the training rows it is −0.02.
3. *A few answers are huge.* Half of the training answers have 13 tokens or fewer. About one in ten has more than 54. The longest has 1,899. Those few do most of the damage, and nothing announces them.

**A useful surprise.** A constant guess gives exactly the same order as sorting by prompt size, because it adds the same amount to everybody. So a prediction helps a scheduler only when it changes the order in the right direction. A smaller average error alone does not prove that.

**The fair way to ask whether prediction matters.** Give the scheduler the true output sizes, as if a perfect estimator existed. This is called an **oracle**. It is impossible in real life and easy in a simulation. The gap between the oracle and the constant is roughly what better predictions could still add. Here it is small. With a bypass limit of 3, the oracle puts 0.86 of 100 more requests on time. Without a limit it is 4.68. So better scheduling is worth more work here than better guessing.

**Where it lives.** `engine.js` has the original features in `history` and the three estimators in `predict`. The newer code is in `ml/features.mjs` and `ml/runtime.mjs`, and `ml/REPORT.md` has the results. `train.py` trained the original models.

**Check yourself**

1. The guess is always 13. The true sizes are 5, 13 and 100. What is the mean absolute error?
2. Why does a constant prediction lead to the same order as the shortest prompt?
3. Name one thing, missing from the recording, that would probably improve predictions.

## 11. Prediction intervals

**An everyday picture.** One sign says "bus in 11 minutes". Another says "bus in 8 to 14 minutes". The second is more useful, if it is honest. It tells you whether you have time to buy a coffee.

**The proper names.** A **prediction interval** is a low and a high value with a promise attached. An 80% interval should contain the truth 80 times out of 100. The share that it really contains is its **coverage**.

**Check it by hand.** Ten answers have 8, 9, 11, 13, 13, 14, 20, 35, 60 and 240 tokens. The interval is 7 to 55. Eight of the ten are inside, so the coverage is 80%. The two outside are the long ones, and those are the ones that hurt.

**Two ways to be wrong.** An interval can be too narrow. Then it promises 80% and delivers less. Or it can be too wide. "Between 1 and 4,096 tokens" is nearly always right and tells you nothing. A good interval keeps its promise and is as narrow as it can be.

**Calibration** means adjusting the interval until its coverage matches its promise. You must do that on rows the model did not learn from. The next chapter explains why.

**What a scheduler does with it.** Two requests both have a best guess of 13 tokens. One interval is 10 to 16, the other is 2 to 400. The second is a gamble. If it turns out long, it blocks a worker for everybody. A careful policy can count that risk. That is the idea behind the policy `robust`.

**Where it lives.** In `ml/runtime.mjs`, `predict` returns `p50`, `low` and `high`. Here `p50` is the best guess, the median. The interval aims for 80%.

**Check yourself**

1. An 80% interval contained the truth for 620 of 1,000 requests. What is wrong with it?
2. Why is an interval with 100% coverage not automatically good?

## 12. Training, validation and test data, and what leakage is

**An everyday picture.** You prepare for an exam with old papers. If the real exam repeats the questions you practised, a good mark shows memory, not understanding.

**The proper names.** The rows are split into three groups, in time order:

| Group | Rows | Used for |
|---|---:|---|
| **Training** | first 5,291 | The model learns from these |
| **Validation** | next 1,764 | You compare models and settings on these |
| **Test** | last 1,764 | You look at these at the end, for an honest final number |

If you compare twenty models on the test rows and keep the best, you have used the test rows for choosing. The winner may only be lucky. The number is no longer honest.

**Why in time order?** In real use you always predict the future from the past. If you shuffle the rows, the model learns from requests that came after the ones it is judged on.

**The proper name for cheating by accident.** **Leakage** means that a model uses information it would not have at the moment of the decision. The scores look good and the live system disappoints.

**Check it by hand.** Request X arrives at 10:00:00 and finishes at 10:00:09. Request Y arrives at 10:00:05. A feature called "size of the previous answer" looks harmless. But at 10:00:05 the answer to X is still being written. Nobody knows its size. A program that reads it from the file is reading the future.

**How the project prevents it.**

- `ml/features.mjs` holds every output size back until the clock has reached the time that request finished.
- `mlops/artifacts.mjs`, function `loadTrace`, returns the training and validation rows only. The model checks cannot read the test rows by accident.
- `scheduler/index.mjs` copies only the declared fields of a request. No policy reads the true output size.

**What even a clean test cannot show.** The data is one recording of under an hour from one service. A good test result says that the finding holds later in the same hour. It does not say that it holds for other users or other days.

**Check yourself**

1. Which group of rows do you use to choose between two models?
2. When is the feature "size of the previous answer" leakage, and when is it fine?
3. Why does the project not shuffle the rows before splitting them?

## 13. Simulation versus measurement

**An everyday picture.** A pilot trains in a flight simulator. She can crash a hundred times and repeat exactly the same storm. But the simulator contains only the weather that somebody programmed. The first real flight can still surprise her.

**The proper names.**

- In a **simulation**, a program calculates when things would happen. An hour of traffic takes a moment, and the result is the same every time.
- In a **measurement**, things really happen and a clock records them. It includes effects that nobody thought of.
- To **replay** a trace is to feed recorded arrivals into a simulation.
- A comparison is **paired** when every policy gets exactly the same requests at the same times. Then a difference can only come from the policy.
- A **seed** is a number that starts a random generator. The same seed gives the same "random" numbers, so a run can be repeated.

**Check why pairing helps.** Two requests take 10 and 100 ms under rule P, and 9 and 99 ms under rule Q. The requests differ from each other by 90 ms, which hides a change of 1 ms. In pairs the picture is clear: both improved by exactly 1.

**How sure is a number?** Another hour of traffic would give slightly different results. To estimate how different, you can draw new samples from the recorded rows many times and look at the spread. This is the **bootstrap**. Requests that arrive together also wait together, so `mlops/evaluate.mjs` draws blocks of 100 neighbouring rows instead of single rows.

**What each tool here can and cannot show.**

| Tool | Shows | Does not show |
|---|---|---|
| Offline simulator, `engine.js` and `sim/` | How policies compare under stated assumptions | How fast any real machine or model is |
| Live server with the synthetic worker | Whether queueing, limits, cancelling and failures work with real clocks | How long a real model takes |
| Simulator calibrated on this laptop, `real/simulate.mjs` | Whether a simulator with measured speeds matches measured times | How another machine or model behaves |
| Live server with a real model (llama.cpp) | Real times and real answers of one model on one laptop | How another machine or model behaves |
| Live server with Ollama | Real model times, if somebody runs it | Nothing yet. It has not been run against a real Ollama |

**How far apart are they?** `validation/sim-vs-measured.mjs` runs the same small workloads through the live server and through the simulator. Both put the three rules in the same order. After adjusting the simulator to the arrival-order run, the average error per request was 6 ms of 1,149 for that rule and 6 ms of 919 for shortest first. With a limit of 3 it was 25 ms of 1,028, because a tiny difference in timing can change who goes next, and then everything after it moves. In an earlier run that happened to shortest first, and its error was 134 ms.

**Where it lives.** `engine.js` is the first simulator. `sim/index.mjs` is the second and more detailed one. `mock-worker.js` is the synthetic worker. `llama-worker.js` connects the real model, and `real/` holds the experiment. [The sequel](docs/LEARN_REAL_MODEL.md) explains them.

**Check yourself**

1. A simulation shows 30% less waiting. What is the honest way to say that?
2. Why must both policies get the same requests?
3. What can the live server with a synthetic worker show that the offline simulator cannot?

## 14. Continuous batching and the KV cache

**An everyday picture.** A ferry leaves when it is loaded, and everybody travels to the far side together. A chairlift is different. At every chair somebody gets on and somebody gets off.

**The proper names.**

- A **batch** is a group of requests that the model works on at the same time. The chips that run large models do many sums at once, so sixteen together take far less than sixteen times as long.
- One **step** writes one token for every request in the batch.
- With **static batching** the group starts and ends together, like the ferry.
- With **continuous batching** finished requests leave and waiting ones join after any step, like the chairlift.

**Check it by hand.** Two seats. A needs 4 steps, B needs 1 and C needs 2.

- Static: A and B start. B is done after step 1, but its seat stays empty until A ends after step 4. C then runs until step 6.
- Continuous: B leaves after step 1. C takes the seat and is done after step 3. A ends after step 4. All work is finished two steps earlier.

**The price of sharing.** The simulator assumes that a step takes 9 ms plus 1 ms for each request in the batch. One request alone gets a token every 10 ms, which is 100 tokens per second. With sixteen, a step takes 25 ms. Each request now gets only 40 tokens per second, but together they get 640.

**The KV cache.** Picture somebody who answers a long report and takes notes while reading. For each new sentence they look at the notes instead of reading the report again. A model does the same. Its notes are called the **key-value cache**, or **KV cache**. They hold the results it already worked out for every earlier token.

**Check the saving.** A prompt of 1,000 tokens and an answer of 100. Without notes the model processes everything again for each new token: 1,000 + 1,001 + ... + 1,099 = 104,950 tokens. With notes it processes the prompt once and then one token at a time: 1,000 + 99 = 1,099. That is about 95 times less.

**The cost is memory.** The notes of all active requests must fit at once. The simulator's default has room for 48,000 tokens and 16 seats. With prompts of 6,000 tokens, eight prompts alone would fill it, and the answers need room too. So memory runs out long before the seats do. And because nobody knows how long the answers will be, a request that fits at the start can run out of room later.

**What this changes for scheduling.** With batching, a long answer takes one seat, not a whole worker. Big requests block others less than in the simple model of chapter 3. A conclusion from the simple model may not survive, and some did not. For chat-like requests, ordering by predicted work beats prompt length by 1,131 ms on average with one request per worker. With batching only 90 ms are left. Pausing requests usually stops paying as well, because the notes of a paused request are thrown away and its prompt must be read again. `research/REPORT.md` has the details.

**Where it lives.** `sim/index.mjs`, server model `batch`. This is a simulation. The live server gives each worker one job at a time. With a real model and more than one worker, the model server batches those jobs. [The sequel](docs/LEARN_REAL_MODEL.md#9-four-at-once-more-together-slower-each) shows what that did on one laptop.

**Check yourself**

1. Four requests are active. How long is a step in the simulator, and how many tokens per second does each request get?
2. What does the KV cache save, and what does it cost?
3. Why can a batch with free seats still refuse a request?

## 15. Concurrency in the live server

### The event loop

**An everyday picture.** One waiter serves many tables. He takes an order, hands it to the kitchen and walks to the next table. He does not stand beside the stove.

**The proper name.** Node, the program that runs this server, has an **event loop**. It runs one piece of JavaScript at a time. While a worker is busy elsewhere, the loop handles other events. This has one good effect: two scheduling decisions can never happen at the same instant. It has one bad effect: a long calculation makes everybody wait, like a waiter telling one table a long story.

### Slots

**An everyday picture.** A hotel has one free room. The guest should leave at noon, but at noon she is still packing. If the desk gives the key to the next guest now, two people are in one room.

**The proper names.** A **slot** is the right to run one job. A job takes a slot when it starts and gives it back when it ends. The number of slots is the **concurrency limit**.

**The rule.** A slot must be held until the work has really stopped. Asking a worker to stop is not the same as the worker having stopped. The first version of `queue.js` freed the slot as soon as a job timed out. With a limit of one, four jobs were seen running together. The contract now says that a worker reports back only when its work has ended, and that a slot is reused only after that. The state in between is called **stopping**.

### Cancelling and timeouts

To **cancel** a waiting job, the server removes it from the queue. To cancel a running one, it sends the worker a signal and waits until the work stops. A **timeout** does the same automatically after a set time. Without it, one stuck job would hold its slot for ever.

### Retries

**An everyday picture.** The phone line drops before your friend has said a word. You call again. Nothing is lost. But if your friend was in the middle of a story, a second call starts a different story from the beginning.

A **retry** runs a failed job again. It is allowed only if the cause may pass, such as a crash, and only if the person has not seen any text. After visible text, a second attempt could begin differently, and the person would see two beginnings that do not match. The workers mark an error as `retryable` only when both conditions hold.

### Circuit breakers

**An everyday picture.** When a cable is faulty, the breaker in your home cuts the power before something burns.

A **circuit breaker** stops sending work to a worker that keeps failing. After a pause it allows a trial. If that works, the worker is back in service. As with electricity, an **open** breaker means that nothing flows.

### Backpressure

**An everyday picture.** A full restaurant tells you at the door to come back later. That is kinder than letting you wait for three hours.

**Backpressure** means refusing new work when there is already too much. Here the queue has a maximum length. A request beyond it gets the answer 429, "queue full", at once. Check the effect: if 64 jobs may wait and each takes one second on one worker, the last waits about 64 seconds. A limit on the queue is really a limit on the wait.

**Refusing who is already too late.** Think of a bakery where people give up after ten minutes. More people come than the baker can serve, so the line has grown to twelve minutes. In strict order, everybody reaches the counter two minutes too late. The baker works all day and nobody is served in time. Now the baker skips whoever has waited too long. The next person has waited nine minutes and is served in time, and so is the one after.

The live queue can do this with the setting `dropLate`. When a worker becomes free, the queue looks at the next request and asks: if it started now, could its first token still arrive before its deadline? If not, the request is refused with the error `too_late`, and the queue looks at the next one. With the real queue, a synthetic worker and a quarter more work than the workers could do, 14 of 100 requests were on time when everybody was answered. When late ones were refused, 84 of 100 were on time. `validation/drop-late.mjs` repeats this.

The price is real. 16 of 100 got no answer at all, and 60 of 100 big requests still missed their deadline. That is why the setting is off by default. Only the owner of a service can decide that no answer is better than a late one.

### Idempotency

**An everyday picture.** Pressing the lift button twice does not call two lifts.

An action is **idempotent** when doing it twice has the same effect as doing it once. A program sends a job and the connection drops. Did the job arrive? It cannot know. So it sends the job again with the same **idempotency key**. The server recognises the key and returns the first job instead of starting a second.

**Where it lives.** `queue.js` implements the queue limit, cancelling, timeouts and retries. `runtime/slots.js` holds the slots and `runtime/breaker.js` is the circuit breaker. `mock-worker.js`, `llama-worker.js` and `ollama-worker.js` mark errors as retryable. `runtime/idempotency.js` remembers keys for ten minutes. The same key with the same content returns the first job. The same key with different content is refused, because that must be a mistake. The Failure lab page lets you cause each of these failures and watch.

**Check yourself**

1. The limit is one. A job times out at second 30, and its worker really stops at second 32. When may the next job start?
2. Why is a retry safe before the first visible text and not after it?
3. Why does the server refuse work instead of accepting everything?
4. What problem does an idempotency key solve?

## 16. Server-sent events

**An everyday picture.** You can phone the station every minute and ask whether your train is there. Or you can listen to the loudspeaker.

**The proper names.** Asking again and again is **polling**. With **server-sent events** the browser opens one connection and the server keeps adding messages to it. The messages go one way, from server to browser. A **WebSocket** is a connection that goes both ways. The live page only needs to hear news. When it wants something, it sends an ordinary request. So one way is enough. It is simpler, and browsers reconnect by themselves.

**Snapshot first, then events.** You arrive late at a football match. Somebody tells you the score. From then on you count the goals yourself. The score is the **snapshot** and each goal is an **event**. Without the snapshot, the goals would tell you too little.

**Check it by hand.** The snapshot says that 3 jobs are waiting and that the last event was number 40. Event 41 is an arrival, so 4 wait. Event 42 is a dispatch, so 3 wait. If the next number is 44, you have missed one. Do not guess. Ask for a new snapshot.

**Slow listeners.** If one browser reads too slowly, unsent messages pile up in the server's memory. `gateway.js` closes a connection when more than 256 KB are waiting for it. The browser connects again and starts from a fresh snapshot. One slow listener must not harm the others.

**Where it lives.** `gateway.js`, function `sse`, sends the snapshot and then every event with its number.

**Check yourself**

1. The snapshot says 5 jobs are waiting, last event 100. Then come 101 arrival, 102 dispatch and 103 dispatch. How many are waiting?
2. Why does this project not need WebSockets?
3. Why is it right to drop a slow listener?

## 17. Storing experiments

**An everyday picture.** "The cake was good" helps nobody next month. You need the amounts, the oven temperature and the time.

**The proper names.** A result is **reproducible** when somebody else can repeat it and get the same. For that, a record needs the settings, the seed, the exact requests and the results. A **hash** is a short fingerprint of a file. If one character changes, the fingerprint changes. `bench.js` checks the fingerprint of the trace before it runs, so nobody compares results from different data by mistake.

**What is stored and what is not.** The live server keeps the settings and the numbers of its comparisons, up to 200 of them. It never stores prompts or answers.

**Safe writing.** Picture replacing a page in a ring binder. You write the new page completely and then swap it. If you are interrupted, the binder still holds the old page or the new one, never half of one. A write like this is **atomic**. The older `history.js` does it by writing a temporary file and renaming it. A database does it with a **transaction**: a group of changes that happens completely or not at all.

**The frozen reference.** `results/benchmark.json` holds the results of the original study. `node bench.js --check` calculates everything again and compares. If something differs, find out why. Do not overwrite the file to make the warning go away.

**A file or a database?** A plain file is enough for a few dozen runs. A **database** adds searching and safe changes. **SQLite** is a database that lives in a single file and needs no separate server, so it suits a tool on one computer. It comes with Node. A server database such as PostgreSQL pays off when several machines write at the same time.

**Changing the format later.** The database stores a version number. When a new program needs a new column, a small step called a **migration** brings an old file up to date. Your old experiments stay readable.

**Where it lives.** `runtime/store.js` is the storage and `runtime/experiments.js` runs, repeats and exports experiments. The file is `.firsttoken/experiments.sqlite`.

**Check yourself**

1. You want to repeat a run from last month. Name three things its record needs.
2. Why write to a temporary file first?
3. `node bench.js --check` reports a difference. Why is it wrong to save the new numbers and move on?

## 18. The model lifecycle

**An everyday picture.** A team has a first-choice goalkeeper. A new one must prove himself in the same training matches before he replaces him. If he then disappoints, the coach brings the old one back.

**The proper names.**

- The **champion** is the estimator in use.
- A **challenger** wants to replace it. The code calls it a candidate.
- The **registry** is the book that records every model, every decision and the reasons.
- **Promotion** makes a candidate the champion. **Rollback** brings the previous champion back.
- A **gate** is a set of limits that a candidate must meet. They are written down before anybody looks at the results, so nobody can move the goalposts.

**What the gate checks.** A candidate needs more than a smaller prediction error. Both models run in the same simulated scheduler under the same twelve conditions as in chapter 8. The gate looks at the prediction error, the number of requests on time, and the three slow-end numbers from chapter 8.

**Three verdicts, not two.** Each change comes with a range, because one hour of data leaves doubt. Take a limit of 5% worse.

| Candidate | Change | Range | Verdict |
|---|---:|---|---|
| P | +1% | −1% to +3% | Pass. The whole range is within the limit |
| Q | +4% | +1% to +8% | Inconclusive. The range crosses the limit |
| R | +9% | +6% to +12% | Fail. The whole range is beyond the limit |

An inconclusive candidate is not promoted. The champion stays until somebody shows that the new one is safe.

**What happened here.** The champion is the constant that always says 13. Five challengers were refused. The most interesting one is `gbdt-v2`, a group of small decision trees. It predicts slightly better than the constant. But its effect on requests on time is +0.08 of 100, with a range from −0.03 to +0.18. That includes zero, so a gain is not shown. That is a real result, not a failure of the project. The process exists to stop a cleverer model that does not help.

**Drift.** A shoe shop orders sizes by last year's sales. Then a primary school opens next door. The old numbers no longer fit. **Drift** means that today's requests look different from the ones the model learned from. One measure is the **population stability index**. Sort the requests into groups, compare the shares then and now, and add up (now − then) × ln(now / then), where ln is the natural logarithm.

**Check it by hand.** During training half the prompts were small and half were large. Now 70% are small and 30% are large.

- Small: (0.7 − 0.5) × ln(0.7 / 0.5) = 0.067
- Large: (0.3 − 0.5) × ln(0.3 / 0.5) = 0.102
- Together: 0.169

The project's limits are 0.1 for "watch" and 0.25 for "act", so this is a case for watching. Drift does not prove that the model got worse. It tells you to look.

**Where it lives.** `mlops/policy.json` holds the limits and the reason for each. `mlops/evaluate.mjs` compares two models, `mlops/drift.mjs` measures drift and `mlops/registry.json` is the book. `node mlops/cli.mjs list` shows the models. `runtime/estimator.js` loads the champion into the live server. It checks the fingerprints first. If something does not match, the server uses a constant instead and says why.

**Check yourself**

1. The limit is 5% worse and the range is +2% to +6%. What is the verdict, and what happens to the champion?
2. Why are the limits written down before the evaluation?
3. The stability index is 0.3. What do you do?

## 19. Observability

**An everyday picture.** You cannot open the engine while you drive. The dashboard shows speed and fuel, and a lamp warns you.

**The proper names.** **Observability** means that you can tell what happens inside a system from what it reports.

- A **metric** is a number over time. A **counter** only goes up, such as requests served. A **gauge** goes up and down, such as requests waiting. A **histogram** counts how many values fell into each range, which lets you estimate percentiles.
- A **log** is a list of single events.
- A **request ID** is a label that stays with one request, so you can follow one complaint through the system.

**Check it by hand.** A counter shows 1,200 at 10:00 and 1,500 at 10:01. That is 300 requests in 60 seconds, or 5 per second.

**Explaining a decision.** A scheduler should be able to say why somebody waits. The function `explain` in `scheduler/index.mjs` returns the current order with a score and a plain sentence for each request, for example that it must wait because an older request has reached its limit. It changes nothing in the queue.

**Privacy.** Reports contain sizes, times and states. They do not contain prompt text.

**Where it lives.** `runtime/metrics.js` writes `/metrics` in the format of Prometheus, a common program that collects such numbers. The histograms cover the wait, the first text and the completion. Every answer from the newer API carries its request ID in the header `x-request-id`. `GET /v1/explain` returns the current order with the reasons. `ops/` has example alerts and a dashboard. Nobody has connected a real Prometheus yet.

**Check yourself**

1. A counter goes from 600 to 1,500 in five minutes. What is the rate per second?
2. Is "jobs waiting now" a counter or a gauge?
3. Somebody says that one request was slow at 14:05. What do you look for first?

## 20. What you can and cannot claim

Say this without being asked. It makes everything else more believable.

**You can say:**

- The policies were compared on recorded arrivals of a real service, in a simulation with assumed speeds.
- The live server really queues, cancels and times jobs, with a synthetic worker.
- The same server has run a small real model on one laptop. There, reading and writing speed and the effect of batching were measured.
- Unlimited shortest first helps many small requests and harms the large ones. In the simulation, a bypass limit protects them and gives back most of the gain.
- On this data, simple estimators did not beat a constant.

**About the rules on the real model:**

- On one laptop with a small model, at 1.3 times the demand it can serve, all three rules that prefer short prompts brought the first word sooner in the mean. Shortest first saved 2.6 s of 8.0 s, with a 95% interval from 1.1 to 4.0 s.
- The same rule made the longest wait in a run 17 s longer on average. With a limit of three overtakes, the longest wait was 16 s shorter than that, and a small growth against arrival order is likely but not shown.
- At 0.9 of what the machine can serve, the differences were too uncertain to decide. Say "undecided", not "no effect".
- The calibrated simulator predicted the direction of every clear difference, but not the times as exactly as demanded in advance.

You may not say that the rules always help, or that the sizes hold for another machine. The whole study is in [research/REAL_MODEL.md](research/REAL_MODEL.md).

**You cannot say:**

- That a rule makes the model faster. A rule changes who waits, not how fast the machine computes.
- That results from one small model on one laptop hold for other models or machines.
- That the results hold for other services. There is one recording of under an hour.
- That the container works for real use. GitHub's test machine has built it, started it and got an answer, and nothing more.
- That the server can pause a running answer. It cannot.

## Answers

**Chapter 1**

1. Reading takes 1,200 / 12,000 = 0.1 seconds, or 100 ms. The first token arrives at 110 ms. All 50 tokens take 500 ms to write, so the last one arrives at 600 ms.
2. Each token depends on the tokens before it. The model has to know the ninth token before it can choose the tenth.
3. The reading time grows, and with it the time to first token. In this simple model the writing time stays the same.

**Chapter 2**

1. Nine requests go first, so it waits 9 × 2 = 18 seconds.
2. When there is never more than one request waiting. Then there is nothing to choose.
3. The size of its answer.

**Chapter 3**

1. The order C, B, A gives first tokens at 60, 260 and 960 ms, so the average is 427 ms. Arrival order is not always bad. It depends on who happens to come first.
2. Any two of these: nobody is overtaken, nobody starves, it needs no information about the request, and it is easy to explain.

**Chapter 4**

1. In arrival order the waits are 0, 8 and 10 minutes, an average of 6. With the shortest first they are 0, 1 and 3 minutes, an average of 1.33.
2. The worker is busy the whole time and does the same total work, 11 minutes, in either order.
3. Before the swap the small job waits 8 minutes for the big one. After it the big job waits 2 minutes for the small one. The swap saves 6 minutes.

**Chapter 5**

1. 61 small requests of 150 ms take 9,150 ms. The big one arrived at 10 ms, so it waits 9,140 ms.
2. No. At 150 ms the worker is free, and the next small request comes only at 200 ms. The big request starts in that gap.
3. The average can improve while a small group gets much worse. You have to look at that group separately.

**Chapter 6**

1. Seven: the four earlier ones and three later ones.
2. D, A, B, C. D is the smallest and goes first. Now A, B and C have each been overtaken once, which is the limit, so they follow in arrival order.
3. It limits how many requests go ahead, not how long each of them takes.

**Chapter 7**

1. The gap is 2,000 ms and closes by 100 ms per second, so after 20 seconds.
2. It spends time on jobs that are already too late, and that delay pushes the next ones over their deadlines too.
3. Cancelling ends the job and loses the finished part. Preempting pauses it, and it continues later from the same place.

**Chapter 8**

1. The average is 50 / 10 = 5 seconds. The median and p90 are 1 second. For p95, position 9.5 is rounded up to 10, so it is 41 seconds.
2. They are the group that a size-based policy can harm, and they are a minority, so overall numbers hide them.
3. You cannot tell. Percentiles cannot be averaged. You need the combined list of requests.

**Chapter 9**

1. 5 × 0.6 = 3 seconds of work per second. With four workers that is 75%.
2. 10 / 4 = 2.5 per second.
3. 2 × 0.8 / 0.2 = 8 seconds.

**Chapter 10**

1. The errors are 8, 0 and 87. The average is 95 / 3 = 31.7 tokens.
2. It adds the same amount to every request, so the differences between them come only from the prompt size.
3. The text of the prompt, the kind of task, or who is asking.

**Chapter 11**

1. Its coverage is 62%, not 80%. It is too narrow and claims more certainty than it has.
2. It may be so wide that it says nothing useful.

**Chapter 12**

1. The validation rows.
2. It is leakage when the previous request had not finished at the moment of the decision. It is fine once that request has finished.
3. In real use the model predicts the future from the past. Shuffling would let it learn from later requests.

**Chapter 13**

1. "In a simulation with these assumed speeds, waiting fell by 30%." Name the assumptions.
2. Otherwise a difference could come from the requests and not from the policy.
3. Whether real timers, limits, cancelling and failure handling behave as designed.

**Chapter 14**

1. 9 + 4 = 13 ms per step, so each request gets about 77 tokens per second.
2. It saves processing earlier tokens again. It costs memory for every token of every active request.
3. Its prompt may need more memory for notes than is left.

**Chapter 15**

1. At second 32, when the work has really stopped.
2. Before visible text nothing contradicts the second attempt. After it the person could see two different beginnings.
3. A queue without a limit makes everybody wait longer and longer. A quick refusal lets the client decide what to do.
4. It lets a client send the same job again after a lost connection without running it twice.

**Chapter 16**

1. 5 + 1 − 1 − 1 = 4.
2. News flows only from the server to the page. The page sends its commands as ordinary requests.
3. Its unsent messages would fill the server's memory. It loses nothing, because it gets a new snapshot when it reconnects.

**Chapter 17**

1. Any three of these: the settings, the seed, the exact requests, the version of the data or the code, and the original results.
2. A crash during writing then leaves the old file or the new one, never a broken one.
3. The difference may be a mistake. Saving over the reference hides it.

**Chapter 18**

1. Inconclusive, because the range crosses the limit. The champion stays.
2. So that nobody can adjust them to fit the result.
3. It is above the limit for acting, so find out what changed and evaluate the model on recent data. Do not replace it blindly.

**Chapter 19**

1. 900 requests in 300 seconds are 3 per second.
2. A gauge, because it goes up and down.
3. Its request ID, to find that one request. Then look at the metrics around 14:05.
