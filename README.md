# ForgeFour · Exposure

**English** · [简体中文](README.zh-CN.md)

## Overview

I recommend starting with the [operations dashboard at 01:59](https://youtu.be/MAsyHVhIO6w?t=119). It shows how an operator can decide which of **3,293 open exposures** need attention first. On day 31 of the simulation, 221 were overdue and 50 involved vulnerabilities known to have been exploited. The top of the dashboard summarizes risk across the fleet. Below it, operators can filter by ecosystem to see which deployments and packages are affected.

With only a few maintenance slots each day, which deployments should get an upgrade first, and which versions should they move to? I entered the Exposure track as a solo participant under the name ForgeFour to answer that question. The service uses deployment inventories, scan results and security advisories to produce a daily upgrade plan. Stage 4 also lets operators look back at a particular day and distinguish what they knew then from what they learned later.

## Project at a glance

| Item | Details |
| --- | --- |
| Team | ForgeFour, solo entry |
| Track | Dark Factory Hackathon 2026 / Exposure |
| Inputs | Deployment inventories, software releases, security advisories, scan results and available maintenance slots |
| Outputs | Daily upgrade plans, risk summaries, historical queries and an operations dashboard |
| Repository | [TFboy1/ForgeFour](https://github.com/TFboy1/ForgeFour) |

## Video walkthrough

- [00:35 · Agent handoff](https://youtu.be/MAsyHVhIO6w?t=35) — The engineer hands over the service commit. The architect integrates it with the analyst’s planner and sends the resulting revision to the auditor for an independent review.
- [00:59 · A blocked release](https://youtu.be/MAsyHVhIO6w?t=59) — Every independent HTTP check passed, but the container never started. After [a one-line change](https://github.com/TFboy1/ForgeFour/commit/1cd41d96fa552a597371762038e7e4269013e652), the auditor tested the new revision.
- [01:59 · Stage 4 dashboard](https://youtu.be/MAsyHVhIO6w?t=119) — See which exposures are overdue and which deployments are affected. The instructions below reproduce the same day in the simulation.

## Repository guide

Each stage builds independently. The public check counts are cumulative, so the Stage 4 total already includes the checks from Stages 1–3.

| Stage and run instructions | Capabilities added | Frozen commit | Local checks in isolation |
| --- | --- | --- | ---: |
| [Stage 1](stage-1/RUN.md) | Track deployments, scans and advisories. Schedule upgrades within available maintenance slots. | [1cd41d9](https://github.com/TFboy1/ForgeFour/commit/1cd41d96fa552a597371762038e7e4269013e652) | 8/8 |
| [Stage 2](stage-2/RUN.md) | Order versions across four ecosystems, let upgrades share a slot and provide an offline dashboard. | [8ef1b97](https://github.com/TFboy1/ForgeFour/commit/8ef1b970360e1b8f1e8257ffffb803527fa19a04) | 20/20 |
| [Stage 3](stage-3/RUN.md) | Solve dependency constraints together, trace dependencies to their roots and query historical state. | [5043caa](https://github.com/TFboy1/ForgeFour/commit/5043caa6f884ee147697675bba8afeaa6f4d2a13) | 26/26 |
| [Stage 4](stage-4/RUN.md) | Handle late scans, revised advisories, accepted risks and upgrades that teams never carried out. | [4d4af77](https://github.com/TFboy1/ForgeFour/commit/4d4af7762869722cb09387149fd8101f6566d203) | 32/32 |

In Stage 4, the [HTTP server](stage-4/server.mjs) reads the [current fleet state](stage-4/fleet.mjs) and [historical records](stage-4/history.mjs). The [planner](stage-4/planner.mjs) compares how much loss each option could prevent. The [dependency solver](stage-4/solver.mjs) checks which upgrades can coexist.

[Agent mandates](mandates/) · [Full Band room export](room.json) · [Model usage](usage.json) · [Factory design and audit record (Chinese)](FACTORY.md)

## Reproduce day 31 from the video

Run the commands from the repository root in a single Bash session with Docker and curl installed. Check that local port 18474 is free. The service exposes test endpoints that can reset and export data, so keep it bound to localhost and use a fresh, disposable container.

```bash
set -eu
docker build -t forgefour:review-4 ./stage-4
cid=$(docker run -d --rm -p 127.0.0.1:18474:8080 forgefour:review-4)
trap 'docker stop "$cid" >/dev/null' EXIT
curl -fsS --retry 10 --retry-all-errors --retry-delay 1 http://127.0.0.1:18474/health
```

The health endpoint returns `{"ready":true}`. A fresh instance has no simulation history. To recreate the demo, use Git and uv to install the official simulator at the revision used during the event. If you already have that revision and its Python environment, set `KIT` and `PY` to their paths and skip this installation step.

```bash
KIT="$(mktemp -d)/kit"
git clone --quiet https://github.com/band-ai/starfield-buildathon-2026.git "$KIT"
git -C "$KIT" checkout --quiet --detach eaa253c6a54a2c5bb65bc094519f5508f76f1979
uv venv --python 3.12 "$KIT/.venv"
PY="$KIT/.venv/bin/python"
uv pip install --python "$PY" -r "$KIT/harness/requirements.txt"
```

Run the simulation with seed 7 for days 0 through 31, inclusive. **This step initializes the test data. Only run it against the fresh container you just started.**

```bash
(
  cd "$KIT/challenges/exposure/test"
  "$PY" -B -X utf8 - <<'PY'
import world_4 as sim

quarter = sim.make_quarter(7)
quarter["reset"]["ops_token"] = "ForgeFourDemoOnly"
client = sim.Http("http://127.0.0.1:18474")
try:
    world = sim.World(quarter, client, 4)
    for _ in range(32):
        world.step()
    sim.audit(world)
finally:
    client.close()
PY
)
curl -fsS -H 'Authorization: Bearer ForgeFourDemoOnly' http://127.0.0.1:18474/summary
```

The summary should match the values shown in the video.

```json
{"day":31,"open_exposures":3293,"overdue":221,"exploited_open":50,"risk":854538}
```

Open the [local dashboard](http://127.0.0.1:18474/dashboard) and enter the demo token `ForgeFourDemoOnly`. The ecosystem filter changes the detail list while the summary still covers the entire fleet.

Exiting the Bash session stops the temporary container. To stop it sooner, run `docker stop "$cid" && trap - EXIT`.

## What the 45.9% reduction measures

The **45.9% reduction in simulated loss** shown in the video comes from a separate local experiment with the frozen Stage 1 release. Each run covered 200 deployments over 90 days. The control group selected upgrades using the starting policy in Section 14 of the specification. The other group followed the service’s plans. Both groups used the same seeds and passed the simulator’s audit independently.

| Seed | Starting policy loss | Stage 1 loss |
| --- | ---: | ---: |
| 7 | 80,301,721 | 42,937,026 |
| 11 | 73,894,441 | 44,918,528 |
| 23 | 66,586,102 | 31,625,182 |
| **Total** | **220,782,264** | **119,480,736** |

Across all three seeds, total loss fell by 101,301,528. The percentage uses the two column totals. This experiment was separate from the Stage 4 dashboard demo. The judges use their own scenarios, so neither these losses nor the public check counts predict the final ranking.

**Known limitation.** Stage 1 did not retain a digest of the request body for some rejected requests. After migration, retrying the same path and idempotency key with a different valid body can still return `422` where `409` is expected. See the [audit record (Chinese)](FACTORY.md#已知限制).
