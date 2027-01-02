# Showing the project

Four scripts: 90 seconds, 90 seconds about the experiment with predictions, five minutes, and three minutes about worker processes that die. Text in quotation marks is what you can say. Practise the clicks once before you present.

## Before you start

1. Run `node serve.js` in the project folder. Leave it running.
2. Open http://127.0.0.1:8787/app/. The label at the top must say "Synthetic worker".
3. Use a wide window. Close other programs that make noise or use the processor.
4. Click **Failure lab**, then **Reset the queue**, so that you begin with an empty queue.

Keep one worker, the default. The effect is easiest to see that way.

## What you will see

One burst of the kind "Mixed sizes" holds ten requests. One of 4,000 tokens starts at once. One of 9,000 follows. Then come eight small ones. A burst takes about seven seconds. These times were measured on 30 December 2026 on the development computer, with the synthetic worker. Yours will differ a little.

| Rule | Small requests, average time to first text | The 9,000 token request | Times it was overtaken |
|---|---:|---:|---:|
| Arrival order | 5.2 s | 3.5 s | 0 |
| Shortest prompt | 2.4 s | 6.4 s | 8 |
| Prompt, capped, limit 3 | 4.0 s | 4.2 s | 3 |

## The 90-second script

**0:00. Overview page.**
"A server that runs a language model can work on only a few requests at once. Everybody else waits. FirstToken decides who goes next, and measures what that costs the others."

**0:15. Click Live queue. Under "Choose the rule", pick Arrival order. Under "Send ten at once", click Mixed sizes.**
"Ten requests arrive together, and two big ones are first. The eight small ones wait behind them, about five seconds on average."

**0:35. Pick Shortest prompt. Click Mixed sizes again.**
"Now the small ones go first and wait about half as long. But look at the big one. The column Passed by counts who went ahead of it, eight requests in the end. It waits almost twice as long. Every rule that helps somebody makes somebody else pay."

**0:55. Click Models.**
"The project also tests models that guess how long an answer will be. Five were refused. The best one predicts slightly better than a constant, but it did not help the scheduler, and the limits were written down before the test."

**1:15. Stay on the page.**
"On recorded Azure traffic, in a simulation, shortest first raises the requests on time from 933 to 1,279 of 1,764. The slow end for long prompts goes from 12 to 21 seconds. The answers you saw are filler text from a stand-in. The project also runs a small real model on this laptop, which I can show separately."

## 90 seconds about predicting the work

Everything on the page is stored, so this demo needs no model, looks the same every time and works without a network. Before you start, open **Experiments** once so that the page is loaded.

**0:00. Experiments page. Click "Go to the measured study: does predicting the work help?".**
"My scheduler serves short prompts first. But a short prompt can ask for a long answer. So I asked: can a small model read the prompt, guess the work, and get people their first text sooner? I wrote down what would count as success before I had an answer to any of these prompts."

**0:15. Point at the figure "Guessed and written".**
"Each dot is one of 200 prompts that the model had never seen. On the line the guess is exact. About a third are within a factor of two. It orders 69% of the pairs right, prompt length 63%. The difference could still be chance."

**0:30. Under "Where does a good guess come from?" click "A limit set by the app".**
"Here is the trap I nearly fell into. If the app already sets a fitting answer limit, that limit alone is 28 points better than prompt length, and my model only 16. A model that is tested with such limits looks clever because the answer was given away. So the deciding test uses the same limit for everybody."

**0:45. Scroll to "Do people get their first text sooner?".**
"Then the real test: 1,536 requests to a real model on this laptop, four rules, the same prompts at the same moments. I compare the prediction with the same rule without it, in eight pairs of runs. With it the first text came 4.9% sooner. But the interval goes from 12.6% sooner to 2.7% later, so I cannot claim a gain."

**1:05. Scroll to "Who gained, who paid".**
"Every bar is one person. 61 got their text sooner, 54 later. An average hides that."

**1:15. Click Models, scroll to "A model that reads the prompt".**
"So the system refuses the model. Two of eight gates are not passed, and the command to promote it fails. The next question may be the better one: use the limit that the app already states, and no model at all. I have only simulated that, with limits I wrote myself."

If somebody asks for proof: `node mlops/length.mjs promote prompt-ridge-v1` in a terminal prints the refusal.

## The five-minute talk

**0:00 to 0:40. The problem. Overview page. Click Arrival order in the figure, then Play. Do the same with Shortest first.**
"Think of one coffee machine after a meeting. It is fast enough for the day and too slow for that moment. Model servers have the same problem. In the recorded traffic, four workers would be busy only 18% of the time, and still only 53% of the requests get their first token within a second. The reason is bursts. In this small example, 1 of 14 people sees a first word in time. With the shortest first, 13 do, and the contract waits much longer."

**0:40 to 1:50. The trade. Live queue.**
1. Pick Arrival order and click Mixed sizes. "The small ones wait behind the big ones."
2. Pick Shortest prompt and click Mixed sizes. "The small ones win. The big one is overtaken eight times."
3. Pick Prompt · capped, leave the limit at 3 and click Mixed sizes. "Now nobody can be overtaken more than three times. The big one is protected, and most of the gain is gone. That is an honest result, and the research shows the same."
4. Under "Recent requests", click a request. "Every request shows its times and its output. While others wait, the board says why the next one is next."

**1:50 to 2:50. Testing it properly. Policy lab.**
1. Choose the requests called Bursts. Scroll to "The trade". "Every rule gets exactly the same requests. Up is better for everybody. To the left is better for long prompts."
2. Scroll to "Is it luck?". "The page repeats the run with 16 other sets of arrivals and shows the range."
3. Under "Each worker serves", choose Up to 8 together. "Real servers work on several requests at once. That changes the advice. With one request per worker, predicting the answer length saves over a second for chat-like work. With batching it saves 90 milliseconds."

**2:50 to 3:40. Models that did not make it. Models page.**
"There is no text in the data, only sizes and times. The size of the prompt says almost nothing about the size of the answer. Even a perfect predictor would add less than one point with the default limit. So the constant stays. A model has to help the scheduler, not only score better."

**3:40 to 4:30. Failures. Failure lab.**
1. Click **Crash a worker**. Watch the event log. "The request failed before any text appeared, so it is safe to try again. After text has appeared, the system never repeats it."
2. Click **Send too many**. "The queue has a limit. A quick refusal is better than a long wait."
3. Click **Reset the queue**.

**4:30 to 5:00. What is real.**
"I keep four kinds of evidence apart. The research is simulated with assumed speeds. A second simulation is calibrated on this laptop. The live queue you saw is real, with a synthetic worker. And a small model, Qwen 1.5B, has answered real prompts on this laptop. The container has only run on GitHub's test machine. One more thing. The simulator had an error that made two ideas look worse than they are. It was found by checking a surprising result. It was fixed, a test was added, everything ran again, and the report says what changed."

## Optional: the real model

Only if llama.cpp and the model file are already on the computer. [REAL_MODEL.md](REAL_MODEL.md) has the steps. Try it once before you present.

1. Stop the server with Ctrl-C. Run `node serve.js --real` and open http://127.0.0.1:8787/app/#/real. The label at the top now shows the model.
2. Under "Or send a mixed set", click **Send all 8 at once**. "These are real prompts and real answers, written on this laptop."
3. Under "Same requests, another rule", choose another rule and click **Send the same set again**. "One run each is a demonstration, not a result."
4. Click **Measured**. "These are the stored measurements. On this laptop, at normal power, the model reads about 824 tokens per second. It writes about 75 per second for one answer."

What to say about the rules on the real model:

"When more was asked than this laptop can serve, shortest first brought the first word 2.6 seconds sooner on average, 5.4 instead of 8.0. But the longest wait in a run grew by 17 seconds on average, so I would use the version that lets nobody be overtaken more than three times. It keeps about two thirds of the gain and avoids most of that." If somebody asks about normal load: "That was too uncertain to decide." The study is in [research/REAL_MODEL.md](../research/REAL_MODEL.md).

## If something goes wrong

| Sign | Do this |
|---|---|
| The label says "Gateway not answering" | Look at the terminal. Start `node serve.js` again and reload the page |
| Requests are still waiting from an earlier click | Failure lab, **Reset the queue** |
| The port is taken | `FIRSTTOKEN_PORT=8788 node serve.js`, then open port 8788 |
| Nothing works | Open `FirstToken.html` with a double click. It shows the original study without a server |

Do not use **Hang a worker** in a short talk. The time limit is 30 seconds, so nothing seems to happen for a long time.

For the questions afterwards, read [INTERVIEW.md](INTERVIEW.md).

## Three minutes about failures: the worker fleet

Stop `node serve.js` first, because the fleet uses the same port. Run `node fleet/launcher.mjs` and open http://127.0.0.1:8787/app/#/failures/fleet. You see three synthetic worker processes.

**0:00. Worker fleet page.**
"One process keeps the queue and decides. Three other processes do the work. They only wait instead of computing, so this is about coordination, not speed. Every second each worker says that it is alive."

**0:30. Failure lab, worker processes. Experiment "A worker dies before any text was shown". Do its two steps.**
"I have really killed that process. It cannot say goodbye. So the coordinator waits six seconds, and then gives the request to another worker. The person sees one complete answer and never learns about it."

**1:20. Experiment "A worker dies after text was shown".**
"The same failure, but now the person has read the first words. A second attempt could say something else. So the request fails and says why. I prefer an honest failure to a mixed answer."

**2:00. The third experiment, which ends the coordinator.**
"The hardest case: the process that decides everything dies. The waiting requests were written to a file before they were accepted, so they come back. Old workers have to register again, and what they still send from before is refused."

**2:40.**
"Is this exactly once? No. A request can run twice. But only one attempt can change it. And all of this is one laptop. I have not tested several computers."

Without the page: `node fleet/launcher.mjs --demo all` does the same in the terminal in about a minute. It says what should happen before each step and compares.

Stop with Ctrl-C. The launcher ends the coordinator first, then the workers, and leaves no process behind.
