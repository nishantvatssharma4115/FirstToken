# What is measured about the fleet, and what is expected

Written on 2 January 2027, before the first run of `fleet/measure.mjs`.

**All workers are synthetic.** They are real processes, and every message, store write and clock is real. But they wait instead of computing. So these numbers say what coordination costs and how it reacts to failures. They say **nothing** about how much faster several computers or graphics cards would be. Everything runs on one laptop over loopback.

The unit of repetition is the trial. Rules are compared inside a trial, on the same requests at the same times. Intervals are 95% Student t over the paired differences. A difference is called clear if its interval excludes zero. Nothing is removed. A run with a failed request stays in and is named.

| Study | Question | Design | Expected |
|---|---|---|---|
| `overhead` | What does it cost to put a worker into its own process? | The same 60 small requests one after another, in one process and with one worker process, 6 pairs, order alternating. Then 200 tiny requests at once on 8 places | A few milliseconds per request, because two more messages and two store writes come in between. Below 10 ms |
| `scaling` | Does the coordinator hold several workers back? | The same 40 requests at once on 1, 2 and 4 processes, and on one process with 4 places, 4 trials | Almost 2 and 4 times as fast, because waiting needs no processor. This shows only that the coordinator is not the bottleneck at this size |
| `routing` | Which strategy is best, and when does it matter? | 5 strategies, 4 equal or 4 unequal workers (speeds 4, 2, 1, 1), load 0.4, load 0.85 and everybody at once, 6 trials of 40 requests | Equal workers: no clear difference, because a request is only handed over when a place is free. Unequal workers: `least_work` is clearly better at load 0.4, where there is a choice, and hardly at once, where there is none |
| `recovery` | How long is a request without a worker after a failure? | 10 times each: worker killed, worker frozen, coordinator killed | Killed or frozen: the lease of 6 s since the last contact, so 5 to 6 s, plus the pause before the next attempt. Coordinator: the 0.5 s that the launcher waits, its start, and then up to some seconds until the workers are back |
| `overload` | How long does the queue need to recover from too much work, and what does a lost worker change? | Load 0.5, then 1.8 for 5 s, then 0.5 again. With arrival order, with shortest first, and with one of four workers killed in the overload. 5 trials | The extra work is about 4 s of everybody's time and half of the machine is free to catch up, so about 8 s. Shortest first empties the queue in the same time, but fewer people wait long. With a lost worker clearly longer |

Main measure: time from the arrival of a request until its first text, by the clock of the coordinator. Also the longest such time, the time until the last answer, and Jain's index over (time needed alone on a worker of average speed / time taken).

## Added after a rehearsal with one trial, before the first run that counts

The rehearsal of `overhead`, `scaling`, `recovery` and `overload` served to find mistakes in the program. Its numbers are not used. It showed that 200 tiny requests on 8 places are decided by the waiting of the workers, so they cannot show where the coordinator itself becomes the limit.

| Study | Question | Design | Expected |
|---|---|---|---|
| `capacity` | How many requests per second can one coordinator hand out and finish? | 400 requests at once, each about 35 ms long, on 8, 16, 32 and 64 places (1, 2, 4 and 8 processes with 8 places), 4 trials | Almost double from 8 to 16 places, then less and less. Somewhere at a few hundred requests per second the coordinator is the limit |
