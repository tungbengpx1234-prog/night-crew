# Night Crew — Morning Report

- **Shift ID**: `shift-2026-12-20T15-00-30-033Z`
- **Generated**: 2026-12-20 23:18:22 UTC+7 | 2026-12-20T16:18:22.740Z
- **Target**: `/workspace/mui-2-bounty-pr/night-shift-agent/night-crew/target`
- **Shift Status**: **RUNNING** (resumes: 0)
- **SonarQube Quality Gate**: **OK**
- **Shift Log**: `/workspace/mui-2-bounty-pr/night-shift-agent/night-crew/runs-v2/night-shift.log`

## Executive Summary

Night Crew completed 3/9 planned maintenance task(s) in shift shift-2026-12-20T15-00-30-033Z (0 failed and safely rolled back; 0 crash resume(s); SonarQube Quality Gate: OK). Total API spend: $0.0460 / $1.30.

## Shift Metrics

| Metric | Value |
| --- | ---: |
| Total Tasks Planned | 9 |
| Completed & Verified | 3 |
| Failed & Rolled Back | 0 |
| Remaining / Pending | 6 |
| Total Execution Attempts | 3 |
| Crash Recoveries (Resumes) | 0 |

## Needs You This Morning

Good morning. 3/5 file(s) fixed and verified overnight; 2 still need you.

- [review] `src/parse.ts` — verified fix ready for your review (https://github.com/tungbengpx1234-prog/night-crew/pull/3); nothing was merged automatically.
- [review] `src/toml/error.ts` — verified fix ready for your review (https://github.com/tungbengpx1234-prog/night-crew/pull/4); nothing was merged automatically.
- [review] `src/toml/stringify.ts` — verified fix ready for your review (https://github.com/tungbengpx1234-prog/night-crew/pull/2); nothing was merged automatically.
- [needs you] `src/toml/date.ts` — 1 round(s), last result: still pending
- [needs you] `src/toml/extract.ts` — 3 round(s), last result: still pending

## Per-File Outcome

| File | Outcome | Rounds | Attempts | Reference / Last Result |
| --- | --- | ---: | ---: | --- |
| `src/parse.ts` | FIXED & VERIFIED | 1 | 1 | `https://github.com/tungbengpx1234-prog/night-crew/pull/3` |
| `src/toml/date.ts` | NEEDS YOU | 1 | 1 | still pending |
| `src/toml/error.ts` | FIXED & VERIFIED | 1 | 1 | `https://github.com/tungbengpx1234-prog/night-crew/pull/4` |
| `src/toml/extract.ts` | NEEDS YOU | 3 | 3 | still pending |
| `src/toml/stringify.ts` | FIXED & VERIFIED | 3 | 3 | `https://github.com/tungbengpx1234-prog/night-crew/pull/2` |

## Completed Fixes Awaiting Human Review

| Task | File | Branch | Commit / PR | Priority | Attempts |
| --- | --- | --- | --- | ---: | ---: |
| `task-sonar-target-src-toml-stringify-ts-l86-s128` | `src/toml/stringify.ts` | `night-crew/fix-sonar-target-src-toml-stringify-ts-l86-s128` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/2) | 70 | 1 |
| `task-sonar-target-src-parse-ts-l197-s8786` | `src/parse.ts` | `night-crew/fix-sonar-target-src-parse-ts-l197-s8786` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/3) | 45 | 1 |
| `task-sonar-target-src-toml-error-ts-l45-s7767` | `src/toml/error.ts` | `night-crew/fix-sonar-target-src-toml-error-ts-l45-s7767` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/4) | 45 | 1 |

## Failed / Rolled-Back Attempts (Honest Root Causes)

_Zero failed or rolled-back tasks in this shift._

## Task Timeline

- `task-sonar-target-src-toml-stringify-ts-l86-s128` [pr_opened] — started: 2026-12-20 22:00:30 UTC+7 | 2026-12-20T15:00:30.689Z | finished: in progress
- `task-sonar-target-src-parse-ts-l197-s8786` [pr_opened] — started: 2026-12-20 22:38:30 UTC+7 | 2026-12-20T15:38:30.711Z | finished: in progress
- `task-sonar-target-src-toml-error-ts-l45-s7767` [pr_opened] — started: 2026-12-20 23:16:31 UTC+7 | 2026-12-20T16:16:31.041Z | finished: in progress
- `task-sonar-target-src-toml-date-ts-l108-s7773` [pending] — started: not started | finished: in progress
- `task-sonar-target-src-toml-extract-ts-l144-s7773` [pending] — started: not started | finished: in progress
- `task-sonar-target-src-toml-extract-ts-l208-s7773` [pending] — started: not started | finished: in progress
- `task-sonar-target-src-toml-extract-ts-l243-s7773` [pending] — started: not started | finished: in progress
- `task-sonar-target-src-toml-stringify-ts-l100-s7773` [pending] — started: not started | finished: in progress
- `task-sonar-target-src-toml-stringify-ts-l87-s7773` [pending] — started: not started | finished: in progress
