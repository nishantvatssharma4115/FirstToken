# Interview guide

Twenty-five questions with short answers you can defend. Say the short answer first. Give the detail only if they ask. The numbers come from the files named in `README.md`. `LEARN.md` explains every idea from the beginning.

## The project

**1. What does it do?**
A model server can work on only a few requests at once. FirstToken decides which waiting request goes next. It also measures what that choice costs the others. It has twelve rules, a live server, a simulator and a study of when each rule helps.

**2. Isn't this just a simulator?**
No, but the simulator is where the comparisons come from, and I say so. There is also a live server that really queues, cancels, retries and times jobs, with a synthetic worker. Both load the same scheduler file. I ran the same small workloads through both. They ranked the rules in the same order. After calibrating on arrival order, the average error per request was 6 ms of 1,149 for that rule, 6 ms of 919 for shortest first and 25 ms of 1,028 with a bypass limit. It varies: in an earlier run one near tie went the other way, and shortest first was 134 ms off. I also connected a small real model through llama.cpp. That is a separate kind of evidence, and I do not mix it with these numbers.

**3. Did you write all of this yourself?**
Answer this one honestly and in your own words. AI coding agents wrote most of the code, ran the experiments and drafted the documents. Say which goals and decisions were yours, and what you read, checked and changed. Then offer to explain any file. Being able to defend the work matters more than having typed it.

**4. The speeds are made up. Why should I believe the results?**
In the original simulation they are assumed. Do not believe its absolute times. Believe the comparisons, within limits. Every rule gets the same requests on the same assumed machine, so a difference comes from the rule. The study also changes the machine model to see which conclusions survive. Some did not, and the report says which. I then measured a real model on my laptop, calibrated the simulator with those speeds, and planned a comparison on the real model.

The result: under overload the real model confirmed the direction. Shortest first brought the first word 2.6 s sooner [1.1, 4.0], and the largest wait grew. The calibrated simulator had the direction right in all 10 clear cases. But 4 of 14 average times were more than 15% off, and I had written down 15% as the limit before measuring. So I use the simulator to choose what to measure, not to promise times. The study is in [research/REAL_MODEL.md](../research/REAL_MODEL.md).

**5. Why care about the first token and not the total time?**
People watch the answer appear. Silence feels broken, and a slow stream does not. The time to the first token is the wait, the reading and one token. The scheduler can change only the wait, so it is the right number to judge a scheduler by. The project tracks completion time too, so a gain is not paid for there.

## Scheduling

**6. Why not always serve the shortest first?**
It gives the lowest average wait when everybody is already waiting, sizes are known and nothing is paused. But big requests can wait for ever. On the recorded traffic it raised the requests on time from 933 to 1,279 of 1,764. The p95 of first tokens for long prompts went from 11.7 to 21.1 seconds.

**7. What does the bypass limit guarantee?**
With a limit of 3, no request is overtaken more than three times. If ten are waiting when you arrive, at most thirteen start before you. It does not promise a time, because those thirteen may be slow.

**8. Your default limit gives back almost all of the gain. Why keep it?**
It comes from the first study, which had a strict rule: no slow-end number may get more than 5% worse. The limit passes 9 of 12 conditions. Later research showed how little it gains: to get 90% of requests on time, it needs the same number of workers as arrival order in three of four parts of the recording. For bursts I would now choose waiting credit, the rule `aging`. I report that instead of hiding it.

**9. Which rule would you choose?**
It depends on the traffic. With a quiet, steady load, arrival order, because reordering gains nothing I can measure. With bursts, `aging`, going by the simulation. With deadlines, earliest deadline first. When one customer can flood the queue, fair sharing. With more work than capacity, none of them: refuse work first.

**10. How does waiting credit prevent starvation?**
The score is the work minus a tenth of the waiting time. A request with 1.5 seconds of work can be overtaken only by requests that arrive within 15 seconds after it. After that, nothing new can pass it.

**11. The average load is 18%. Why does anybody wait?**
Because requests come in bursts. In the test rows, 83% of the seconds have no arrival, and one second has 38. Four workers are idle most of the time and overloaded for short moments. Averages hide that, so always ask about the peaks.

**12. What happens when there is more work than capacity?**
No order can save it. Refusing requests that are already too late raised arrival order from 9% to 87% on time in the simulation. The price is that 13% got no answer. I then built it into the live queue and measured it with real clocks and a synthetic worker: 14% to 84%, and the simulator had calculated 84% for those requests. A quick refusal is better than a late answer that nobody waits for.

## Prediction

**13. Why did your neural network lose?**
Because the data has almost nothing to learn. There is no text, only sizes and times. The rank correlation between prompt size and answer size is −0.01, and its interval includes zero. The longest 5% of the answers cause half of the error, and nothing announces them. The network fitted noise and did worse than always guessing 13 tokens. A better network would not help. Better information might.

**14. Then why did you build that part?**
To answer the question with evidence. A perfect predictor would add only 0.86 points of requests on time under the limit of 3, and 4.68 without it. So I know that the work belongs in the limit and not in the model. That is worth more than a model with a nice score.

**14b. And when the model can read the prompt?**
I tested that on a real model. It orders 68.9% of the request pairs right, prompt length 63.1%, and with 40 kinds of request that could be chance. In the scheduler the first text came 4.9% sooner, with an interval from 12.6% sooner to 2.7% later. I had asked for 5% and an interval without zero, so the model is rejected. The lesson I would tell first: with answer limits that fit the task, the limit alone orders 87.7% right. I wrote those limits together with the prompts, so real ones may do worse, and I have not measured that rule in the scheduler. My earlier test had such limits, and the model looked better than it was ([SESSION_03_FINAL_REPORT.md](../SESSION_03_FINAL_REPORT.md)).

**15. You refused a model that predicts better. Why?**
`gbdt-v2` has a slightly smaller error. But the scheduler gets +0.08 points with an interval from −0.03 to +0.18. That includes zero. The rules were written before the test: a new model must show a gain, not only avoid harm.

**16. How did you avoid leakage?**
The rows are split in time order. A finished answer becomes visible to the features only after its finish time. The code that compares models cannot load the test rows. The scheduler copies only allowed fields, so it never sees the true answer size.

**17. What do your intervals mean?**
I resample the same requests for both rules many times and look at the spread of the difference. Neighbouring requests share a queue, so the model checks resample blocks of 100. An interval that includes zero means I cannot claim a difference. I made many comparisons without a correction, so a few small effects may be luck.

## The live system

**18. How do you keep the concurrency limit honest?**
A slot is free only when the work has really stopped, not when I asked it to stop. The first version got this wrong. With a limit of one, a check found four jobs running after timeouts. Now a worker reports only when its work has ended, and the slot shows `stopping` until then.

**19. When do you retry, and what if a worker keeps failing?**
Only when the cause may pass, such as a crash, and only if the person has seen no text. After visible text, a second attempt could begin differently, and the two would not match.
If a worker fails three times in a row, a circuit breaker stops sending it work, waits, then tries one job. If the trial fails, it waits longer. The other workers carry on.

**20. Why server-sent events and not WebSockets?**
News flows only from the server to the page. Commands are ordinary requests. Every connection starts with a full snapshot and then gets numbered events, so a page that missed something starts again from a correct state.

**21. Why not Kafka?**
Kafka moves long, ordered streams of events between many services. I need the opposite: pick any waiting request, change the order at every step and drop cancelled ones. One process owns the queue, so a list in memory is enough, with a small database file when the waiting requests must survive a crash. In the worker fleet, leases do what people often want a broker for: a dead worker loses its request, and another one gets it.

**22. Why SQLite and no framework?**
One program on one computer writes the data. SQLite is one file and comes with Node. No framework means nothing to install and every line is mine to explain. The price is more code to test. PostgreSQL makes sense once several machines write at the same time.

**23. What would break first at scale?**
First, there is one coordinator. With `--fleet` its waiting requests survive a crash, but while it is down nobody is served, and a second one would not share them. Next, each decision walks through all waiting requests. The queue is limited to 1,000, so that is fine today. For tens of thousands I would use a structure that keeps them sorted. Last, a model server with its own queue can undo my order, because it reorders out of my sight.

**24. How would you put this in front of a real model server?**
I did it with llama.cpp on one laptop. Measure its reading and writing speed first. Then use the cost of a token to the machine, not the speed one request sees, because a batch shares each step. Send only as many requests as the server has places for, so its own queue stays empty. I tested that: with four requests and two places, two waited inside the server. Expect less from predictions: with batching, their advantage over prompt length fell from 1,131 to 90 ms for chat-like work.

**25. What was the worst mistake in the project?**
The simulator told the rules how slowly one request writes in a batch, not what a token costs the machine. That made prediction and pausing look worse, and waiting credit better, than they are. It was found by asking whether a surprising result came from the setup itself. It was fixed, a regression test was added, all six experiments ran again, and the report says what changed. The lesson: check a surprising result before you present it.

## Several worker processes

**26. A worker process dies in the middle of a request. What happens?**
The coordinator hears nothing for six seconds and declares the worker's hold on the request, its lease, over. If no text was shown, the request goes back to its old place in the queue and another worker takes it. If the person had read a part, the request fails with a clear reason, because a second answer could say something else.

**27. Is that "exactly once"?**
No. A silent worker may still be computing when the second one starts. I guarantee less, and say so: only one attempt can change a request. Every attempt has its own number, and a message with an old number is refused. That is called fencing.

**28. Why does the worker stop by itself before its lease ends?**
It stops after five seconds without an answer, one second before the coordinator gives its work away. Otherwise a worker that is merely cut off would go on writing an answer that nobody may use.

**29. Did four worker processes make it four times faster?**
Only with synthetic workers that wait. That shows that coordination is not the limit. On one laptop with one graphics chip, four processes do not make the model faster, and I do not claim it.

**30. What does the routing rule bring?**
It decides only when several places are free, because a request is handed over only then. With every place busy, the order of the requests matters and the choice of the worker does not. Measured with synthetic workers: nothing useful when all are equally fast. With unequal ones and little load, 0.09 s of 0.33 s, and that is a hint, not a proof ([research/FLEET.md](../research/FLEET.md)).

More of these, from easy to hard, are in [LEARN_DISTRIBUTED_SYSTEMS.md](LEARN_DISTRIBUTED_SYSTEMS.md).

## Resume bullets

Use only these. Each is backed by a file in the project. The work was done with AI coding agents, so keep a bullet only if you can explain that part from the code, and say how it was built when somebody asks.

- Built a request scheduler for language-model serving with twelve interchangeable policies. One module runs in a live Node.js server, a discrete-event simulator and the browser.
- Replayed recorded Azure traffic in simulation and measured the cost of shortest-first scheduling: requests on time rose from 933 to 1,279 of 1,764, while p95 time to first token for long prompts rose from 11.7 to 21.1 seconds.
- Ran 10,596 paired simulations with bootstrap intervals and showed that continuous batching shrinks the benefit of output-length prediction from 1,131 to 90 ms on chat-like workloads.
- Evaluated output-length estimators with chronological splits and leakage-safe features. A gate with limits set in advance refused five challengers, including one with a lower error.
- Implemented a live gateway without npm dependencies: server-sent events, SQLite storage, retries only before visible output, circuit breakers, and worker slots held until work has stopped.
- Validated the simulator against the live gateway with a synthetic worker. Both ranked three policies in the same order, with a mean error of 6 to 25 ms per request after calibration (up to 134 ms in an earlier run).
- Connected the gateway to a local llama.cpp server with a 4-bit 1.5B model and measured it on an 8 GB Apple M3: about 824 prompt tokens read per second, and 110 tokens per second over a workload with four requests at once against 52 with one.

About real models, claim only what was measured: one small model on one laptop. Do not add claims about data centre GPUs, users or production. None of those exist.

About the rules on the real model:

- Compared four scheduling rules on 2,816 real model requests with a plan fixed in advance: under overload, shortest first cut the mean time to first token by 32% (95% interval 1.1 to 4.0 s of 8.0 s), at the price of a longer worst wait, most of which a limit of three overtakes avoided.

- Tested whether predicting answer length from the prompt helps a scheduler: 400 new prompts split by kind of request, success criteria fixed in advance, 8 paired trials on a real model. The gain of 4.9% was not distinguishable from zero (95% interval -12.6% to +2.7%), so the system refused the model.

Never give the 32% without "under overload" and "on one laptop". At normal load the result was undecided. The study is in [research/REAL_MODEL.md](../research/REAL_MODEL.md).

[LEARN_REAL_MODEL.md](LEARN_REAL_MODEL.md) ends with more interview questions about the real model.
