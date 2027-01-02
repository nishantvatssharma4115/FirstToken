# Active backlog

Open work, most valuable first. Finished work is in [DEVELOPMENT_LOG.md](DEVELOPMENT_LOG.md).

| # | Item | Why it matters |
|---|---|---|
| 1 | Repeat the study of one place against four with both alternating, and with steady demand | It is decided for a burst of 24 requests: the places matter more than the rule. The two blocks ran one after the other |
| 2 | More trials at busy load and for "everybody at once", in one power state | Both are undecided, not answered |
| 3 | Choose the default rule with a stated limit on harm | On the real model, a limit of 3 kept 69% of the gain and avoided most of the longer wait. In the simulation on the Azure trace it gave back almost all of the gain. The two disagree, so the limit belongs to the workload. In Session 3, at twice the possible demand, the limit of 3 made long prompts wait 22.4% longer [3.9, 40.9], more than the harm that predictions were allowed |
| 4 | Measure with the prompt cache on and with conversations | The order then changes the cost of reading, and no rule here knows that |
| 5 | Calibrate the simulator per power state | All its errors point the same way |
| 6 | Order by the answer limit that the app states, and measure it | On 200 new prompts the limit alone ordered 87.7% of the pairs right when it fits the kind of answer, the model that reads the words 76.1%. It needs no trained model, but those limits were written by the author of the prompts, and the gain in the scheduler is only simulated and not certain. The earlier "85% against 77%" came from prompts that were already looked at, with limits that gave the answer away |
| 7 | Start the compose file with Prometheus and Grafana | Alerts and dashboard have never been seen working |
| 8 | `edf` estimates first tokens about 23 ms too early under batching | Small, and only in the simulator |
| 9 | Test the predictor on more kinds of request | 40 kinds leave an interval of 16 points. The difference to prompt length may be real and is not shown |
| 10 | Two computers: encryption, a secret per worker, backend names with the computer, lost and late messages | Everything so far is one laptop |
| 11 | A test for "acknowledge only after storing", and attempt numbers that cannot repeat when the database is deleted | The two known gaps of the fleet |
