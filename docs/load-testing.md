# Load and soak testing

`packages/hub/test/load` puts a Hub under load and says whether it still did its job. It starts its
own Hub on a schema it creates and drops, with fake Nodes, and takes no Hub address, so it cannot
be pointed at a lab in use.

## Run it

After `pnpm install` and `pnpm build`, with a throwaway Postgres:

```bash
docker run -d --rm --name xenon-test-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
```

```bash
XENON_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/postgres pnpm --filter @xenon-device-management/hub load
```

| Flag                       | Default | Meaning                                                            |
| -------------------------- | ------- | ------------------------------------------------------------------ |
| `--seconds` or `--minutes` | 60 s    | How long clients keep asking                                       |
| `--nodes`                  | 5       | Fake Nodes                                                         |
| `--devices`                | 4       | Devices on each Node                                               |
| `--clients`                | 40      | Clients at once; more than there are devices makes a queue         |
| `--churn`                  | 0 (off) | Every so many seconds, cut one Node's connection and bring it back |

Flags go after `--`, for a soak:

```bash
XENON_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/postgres pnpm --filter @xenon-device-management/hub load -- --minutes 15 --churn 30
```

Each client asks for a device (waiting up to 10 s), holds it 50 to 400 ms, sometimes renews, and
ends the session, a fifth of them as failed. Two readers poll what a dashboard and a metrics scraper
do. The report is JSON on standard output; a line each minute on standard error shows drift.

## What fails a run

Exit code 1 when any of these happen. "No problem found" means these only.

- No session was granted, or the Hub exited.
- A call answered something it should not.
- A client was told it holds a device another client still held.
- Afterwards, within 60 s: an active lease, a waiting request, or a device not back to available.

Latency, throughput and memory are reported and never judged. A failed run keeps the Hub's log in
the system's temporary directory and prints its path.

## What it does not cover

Fake Nodes answer at once, so grant and cleanup cost nothing a real phone would. Sessions are
lease-only: no `/wd/hub`, live screens, recordings or artifacts. One Hub, one organisation, the
bootstrap key, no pools, teams, groups or bookings. A soak of minutes does not stand in for weeks.

## Measured on 2026-12-08

Apple M1 Pro (10 cores, 16 GB), Node 22, Hub, load and Postgres 16 (Docker) on the same machine,
with the queue fixes of pull requests 206 and 208. Times in milliseconds. The Mac was doing other
work too (an Android emulator ran; load average 5 to 24), and repeats of one row differ widely, so
a row run more than once shows its lowest and highest. Treat them as a rough baseline for this
machine, not a capacity figure.

| Devices | Clients | Runs | Granted per second | Grant p50     | End p50     | Outwaited 10 s |
| ------- | ------- | ---- | ------------------ | ------------- | ----------- | -------------- |
| 20      | 1       | 1    | 2.8                | 49            | 60          | none           |
| 20      | 40      | 3    | 18 to 33           | 562 to 1033   | 396 to 558  | none           |
| 300     | 100     | 3    | 12 to 27           | 1833 to 7801  | 563 to 723  | none           |
| 200     | 300     | 3    | 23 to 30           | 8715 to 11141 | 907 to 1044 | 0 to 51        |
| 8       | 200     | 1    | 19                 | 7675          | 539         | 260 requests   |
| 8       | 400     | 1    | 18                 | 14042         | 537         | 937 requests   |

Every run was clean. The runs lasted 30 to 120 s.

**Soak:** 15 minutes, 20 devices on 5 Nodes, 40 clients, one Node cut every 30 s: 29,737 sessions
(33 a second), grant p50 544 and p95 895, end p50 384 and p95 551, no errors, nothing left held.
The Hub's memory peaked at 220 MB, and its reading each minute was 133 to 164 MB. Each minute
granted 977 to 2,329 sessions, with no downward trend.

**Before and after the two fixes**, on the same machine: the queue code from before them and the
code with them, two runs of each, alternated. Granted per second:

| Devices | Clients | Before   | After    |
| ------- | ------- | -------- | -------- |
| 20      | 40      | 29 to 36 | 18 to 33 |
| 300     | 100     | 17 to 32 | 24 to 27 |
| 200     | 300     | 20 to 23 | 30       |

The first two rows show no difference beyond the spread between repeats. At 200 devices the fixed
code granted more, and ending took 0.9 s at the median instead of 3.4 to 3.6 s.

Measured before the fixes, a long queue broke the old code: with 8 devices and 400 clients no
client was told it had a device for a whole 120 s run, and with 200 clients some cancels of waiting
requests answered 404.

## What limits it

**The queue is served one request at a time.** One pass takes each request that was waiting when
it began: claim it, lease a device, tell the Node, record it. No run here granted more than 33
sessions a second, however many devices were free. In runs made before the two fixes, with timing
logs added, neither the Hub nor Postgres used more than about half a core, and Postgres waited on
its write-ahead log; this was not measured again.

**Starting a session waits for that pass.** `LeasedSessionService.create` answers only once a pass
that began after the call has finished, and its `waitMs` starts after that, so a create can take
longer than it asked to wait. Ending a session waits at most half a second for the pass that offers
its device on, and so can answer before the next request has it.

**A request arriving during a pass waits for the next one**, whatever its priority.

**A long queue costs throughput**, since each pass also tries every request no device is free for.

For scale, 300 phones running one-minute tests ask for 5 sessions a second. These limits matter for
bursts and for long queues, not for steady use of a lab that size.
