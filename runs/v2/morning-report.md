# Night Crew — Morning Report

- **Shift ID**: `shift-2026-12-20T15-00-30-033Z`
- **Generated**: 2026-12-21 04:41:53 UTC+7 | 2026-12-20T21:41:53.643Z
- **Target**: `/workspace/mui-2-bounty-pr/night-shift-agent/night-crew/target`
- **Shift Status**: **COMPLETED** (resumes: 1)
- **SonarQube Quality Gate**: **OK**
- **Shift Log**: `/workspace/mui-2-bounty-pr/night-shift-agent/night-crew/runs-v2/night-shift.log`

## Executive Summary

Night Crew completed 8/9 planned maintenance task(s) in shift shift-2026-12-20T15-00-30-033Z (1 failed and safely rolled back; 1 crash resume(s); SonarQube Quality Gate: OK). Total API spend: $0.1317 / $1.30.

## Shift Metrics

| Metric | Value |
| --- | ---: |
| Total Tasks Planned | 9 |
| Completed & Verified | 8 |
| Failed & Rolled Back | 1 |
| Remaining / Pending | 0 |
| Total Execution Attempts | 9 |
| Crash Recoveries (Resumes) | 1 |

## Needs You This Morning

Good morning. 5/5 file(s) fixed and verified overnight; 0 still need you.

- [review] `src/parse.ts` — verified fix ready for your review (https://github.com/tungbengpx1234-prog/night-crew/pull/3); nothing was merged automatically.
- [review] `src/toml/date.ts` — verified fix ready for your review (https://github.com/tungbengpx1234-prog/night-crew/pull/5); nothing was merged automatically.
- [review] `src/toml/error.ts` — verified fix ready for your review (https://github.com/tungbengpx1234-prog/night-crew/pull/4); nothing was merged automatically.
- [review] `src/toml/extract.ts` — verified fix ready for your review (https://github.com/tungbengpx1234-prog/night-crew/pull/6); nothing was merged automatically.
- [review] `src/toml/stringify.ts` — verified fix ready for your review (https://github.com/tungbengpx1234-prog/night-crew/pull/2); nothing was merged automatically.

## Per-File Outcome

| File | Outcome | Rounds | Attempts | Reference / Last Result |
| --- | --- | ---: | ---: | --- |
| `src/parse.ts` | FIXED & VERIFIED | 1 | 1 | `https://github.com/tungbengpx1234-prog/night-crew/pull/3` |
| `src/toml/date.ts` | FIXED & VERIFIED | 1 | 1 | `https://github.com/tungbengpx1234-prog/night-crew/pull/5` |
| `src/toml/error.ts` | FIXED & VERIFIED | 1 | 1 | `https://github.com/tungbengpx1234-prog/night-crew/pull/4` |
| `src/toml/extract.ts` | FIXED & VERIFIED | 3 | 3 | `https://github.com/tungbengpx1234-prog/night-crew/pull/6` |
| `src/toml/stringify.ts` | FIXED & VERIFIED | 3 | 3 | `https://github.com/tungbengpx1234-prog/night-crew/pull/2` |

## Completed Fixes Awaiting Human Review

| Task | File | Branch | Commit / PR | Priority | Attempts |
| --- | --- | --- | --- | ---: | ---: |
| `task-sonar-target-src-toml-stringify-ts-l86-s128` | `src/toml/stringify.ts` | `night-crew/fix-sonar-target-src-toml-stringify-ts-l86-s128` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/2) | 70 | 1 |
| `task-sonar-target-src-parse-ts-l197-s8786` | `src/parse.ts` | `night-crew/fix-sonar-target-src-parse-ts-l197-s8786` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/3) | 45 | 1 |
| `task-sonar-target-src-toml-error-ts-l45-s7767` | `src/toml/error.ts` | `night-crew/fix-sonar-target-src-toml-error-ts-l45-s7767` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/4) | 45 | 1 |
| `task-sonar-target-src-toml-date-ts-l108-s7773` | `src/toml/date.ts` | `night-crew/fix-sonar-target-src-toml-date-ts-l108-s7773` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/5) | 30 | 1 |
| `task-sonar-target-src-toml-extract-ts-l144-s7773` | `src/toml/extract.ts` | `night-crew/fix-sonar-target-src-toml-extract-ts-l144-s7773` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/6) | 30 | 1 |
| `task-sonar-target-src-toml-extract-ts-l208-s7773` | `src/toml/extract.ts` | `night-crew/fix-sonar-target-src-toml-extract-ts-l208-s7773` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/7) | 30 | 1 |
| `task-sonar-target-src-toml-extract-ts-l243-s7773` | `src/toml/extract.ts` | `night-crew/fix-sonar-target-src-toml-extract-ts-l243-s7773` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/8) | 30 | 1 |
| `task-sonar-target-src-toml-stringify-ts-l100-s7773` | `src/toml/stringify.ts` | `night-crew/fix-sonar-target-src-toml-stringify-ts-l100-s7773` | [PR](https://github.com/tungbengpx1234-prog/night-crew/pull/9) | 30 | 1 |

## Failed / Rolled-Back Attempts (Honest Root Causes)

- **task-sonar-target-src-toml-stringify-ts-l87-s7773** (`src/toml/stringify.ts`, attempts: 1): Tirion produced an empty diff; no changes to verify

## Task Timeline

- `task-sonar-target-src-toml-stringify-ts-l86-s128` [pr_opened] — started: 2026-12-20 22:00:30 UTC+7 | 2026-12-20T15:00:30.689Z | finished: in progress
- `task-sonar-target-src-parse-ts-l197-s8786` [pr_opened] — started: 2026-12-20 22:38:30 UTC+7 | 2026-12-20T15:38:30.711Z | finished: in progress
- `task-sonar-target-src-toml-error-ts-l45-s7767` [pr_opened] — started: 2026-12-20 23:16:31 UTC+7 | 2026-12-20T16:16:31.041Z | finished: in progress
- `task-sonar-target-src-toml-date-ts-l108-s7773` [pr_opened] — started: 2026-12-21 04:32:39 UTC+7 | 2026-12-20T21:32:39.032Z | finished: in progress
- `task-sonar-target-src-toml-extract-ts-l144-s7773` [pr_opened] — started: 2026-12-21 04:34:30 UTC+7 | 2026-12-20T21:34:30.658Z | finished: in progress
- `task-sonar-target-src-toml-extract-ts-l208-s7773` [pr_opened] — started: 2026-12-21 04:36:26 UTC+7 | 2026-12-20T21:36:26.744Z | finished: in progress
- `task-sonar-target-src-toml-extract-ts-l243-s7773` [pr_opened] — started: 2026-12-21 04:38:04 UTC+7 | 2026-12-20T21:38:04.047Z | finished: in progress
- `task-sonar-target-src-toml-stringify-ts-l100-s7773` [pr_opened] — started: 2026-12-21 04:39:53 UTC+7 | 2026-12-20T21:39:53.655Z | finished: in progress
- `task-sonar-target-src-toml-stringify-ts-l87-s7773` [failed_rolled_back] — started: 2026-12-21 04:41:31 UTC+7 | 2026-12-20T21:41:31.489Z | finished: 2026-12-21 04:41:43 UTC+7 | 2026-12-20T21:41:43.420Z
