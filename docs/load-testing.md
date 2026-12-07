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
XENON_TEST_DATABASE_URL=postgresql://postgres:test@localhost:54329/postgres pnpm --filter @xenon/hub load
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
XENON_TEST_DATABASE_URL=postgresql://postgres:test@localhost:54329/postgres pnpm --filter @xenon/hub load -- --minutes 15 --churn 30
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

Apple M1 Pro (10 cores, 16 GB), Node 22, Hub, load and Postgres 16 (Docker) on the same machine.
Times in milliseconds, p50 / p95. Treat them as a baseline for this machine, not a capacity figure.

| Devices | Clients | Granted per second | Grant        | End         | Result                                                |
| ------- | ------- | ------------------ | ------------ | ----------- | ----------------------------------------------------- |
| 20      | 1       | 3.1                | 33 / 51      | 52 / 93     | clean                                                 |
| 20      | 40      | 38                 | 532 / 633    | 282 / 443   | clean                                                 |
| 300     | 100     | 36                 | 1976 / 2548  | 455 / 1660  | clean                                                 |
| 200     | 300     | 26                 | 7520 / 13784 | 3760 / 5616 | clean                                                 |
| 8       | 200     | 11                 | 8769 / 15066 | 3552 / 8446 | two cancels answered 404; 357 requests outwaited 10 s |

**Soak:** 15 minutes, 20 devices on 5 Nodes, 40 clients, one Node cut every 30 s: 29,438 sessions
(33 a second), grant 582 / 827, end 333 / 557, no errors, nothing left held. The Hub's memory
peaked at 350 MB and stayed between 161 and 171 MB from the second minute on. Each minute granted
1,277 to 2,374 sessions, with no downward trend.

The table's runs lasted 40 to 90 s. The rows with 1 client, 300 devices and 8 devices ran with
temporary timing logs added to the built Hub. The pass times below come from such a repeat of the
200-device run.

## What limits it

**The queue is served one request at a time.** One pass takes each waiting request in turn: claim
it, lease a device, tell the Node, record it. Here that was 25 to 40 ms a grant, so a Hub granted
between 26 and 38 sessions a second however many devices were free. Neither the Hub (about half a
core) nor Postgres (about half a core) was busy; Postgres waited on its write-ahead log.

**Starting and ending a session wait for that pass.** `LeasedSessionService.create` and `end` both
await `dispatch()`, which returns only when the running pass, and any asked for meanwhile, is done.
With 300 clients a pass took up to 7 s: ending took seconds with nothing to wait for, and a create
asking to wait 10 s was answered after up to 19 s.

**A long queue costs throughput**, since each pass also tries every request no device is free for.

For scale, 300 phones running one-minute tests ask for 5 sessions a second. These limits matter for
bursts and for long queues, not for steady use of a lab that size.

## Found, not yet fixed

**Cancelling a waiting request can fail.** If `DELETE /xenon/api/v1/sessions/:id` arrives while the
queue is trying that request, `end` finds it neither waiting nor holding a device, answers 404, and
the request stays queued. It can then be granted a device nobody will use, held until its lease runs
out. `/wd/hub` gives up on a request through the same call. The longer the queue, the likelier it is.
