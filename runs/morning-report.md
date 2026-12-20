# Night Crew — Morning Report

- **Shift ID**: `shift-2026-12-19T09-13-59-232Z`
- **Generated**: 2026-12-20 19:24:33 UTC+7 | 2026-12-20T12:24:33.122Z
- **Target**: `/workspace/mui-2-bounty-pr/night-shift-agent/night-crew/target`
- **Shift Status**: **COMPLETED** (resumes: 1)
- **SonarQube Quality Gate**: **OK**
- **Shift Log**: `/workspace/mui-2-bounty-pr/night-shift-agent/night-crew/runs/night-shift.log`

## Executive Summary

The overnight maintenance shift for December 19, 2026 completed with 17 total tasks, including 16 that failed and were rolled back, and 1 that crashed and resumed. Sonar Gate status is OK.

## Shift Metrics

| Metric | Value |
| --- | ---: |
| Total Tasks Planned | 17 |
| Completed & Verified | 1 |
| Failed & Rolled Back | 16 |
| Remaining / Pending | 0 |
| Total Execution Attempts | 18 |
| Crash Recoveries (Resumes) | 1 |

## Needs You This Morning

Good morning. 1/5 file(s) fixed and verified overnight; 4 still need you.

- [review] `src/currency.ts` — verified fix ready for your review (f2fbd7e); nothing was merged automatically.
- [needs you] `src/invoice.ts` — 4 round(s), last result: Tirion timed out after 900s
- [needs you] `src/report.ts` — 4 round(s), last result: Verification failed: lint (exit 1)
- [needs you] `src/retry.ts` — 4 round(s), last result: Verification failed: lint (exit 1)
- [needs you] `src/webhook.ts` — 4 round(s), last result: Verification failed: typecheck (exit 2), lint (exit 1)

## Per-File Outcome

| File | Outcome | Rounds | Attempts | Reference / Last Result |
| --- | --- | ---: | ---: | --- |
| `src/currency.ts` | FIXED & VERIFIED | 1 | 1 | `f2fbd7e` |
| `src/invoice.ts` | NEEDS YOU | 4 | 5 | Tirion timed out after 900s |
| `src/report.ts` | NEEDS YOU | 4 | 4 | Verification failed: lint (exit 1) |
| `src/retry.ts` | NEEDS YOU | 4 | 4 | Verification failed: lint (exit 1) |
| `src/webhook.ts` | NEEDS YOU | 4 | 4 | Verification failed: typecheck (exit 2), lint (exit 1) |

## Completed Fixes Awaiting Human Review

| Task | File | Branch | Commit / PR | Priority | Attempts |
| --- | --- | --- | --- | ---: | ---: |
| `task-eslint-src-currency-ts` | `src/currency.ts` | `night-crew/fix-eslint-src-currency-ts` | `f2fbd7e` | 55 | 1 |

## Failed / Rolled-Back Attempts (Honest Root Causes)

- **task-eslint-src-webhook-ts** (`src/webhook.ts`, attempts: 1): Verification failed: typecheck (exit 2), lint (exit 1)
- **task-eslint-src-webhook-ts-r2** (`src/webhook.ts`, attempts: 1): Verification failed: typecheck (exit 2), lint (exit 1)
- **task-eslint-src-webhook-ts-r3** (`src/webhook.ts`, attempts: 1): Verification failed: typecheck (exit 2), lint (exit 1)
- **task-eslint-src-webhook-ts-r4** (`src/webhook.ts`, attempts: 1): Verification failed: typecheck (exit 2), lint (exit 1)
- **task-eslint-src-retry-ts** (`src/retry.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-retry-ts-r2** (`src/retry.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-retry-ts-r3** (`src/retry.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-retry-ts-r4** (`src/retry.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-invoice-ts** (`src/invoice.ts`, attempts: 2): Verification failed: lint (exit 1)
- **task-eslint-src-invoice-ts-r2** (`src/invoice.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-invoice-ts-r3** (`src/invoice.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-invoice-ts-r4** (`src/invoice.ts`, attempts: 1): Tirion timed out after 900s
- **task-eslint-src-report-ts** (`src/report.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-report-ts-r2** (`src/report.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-report-ts-r3** (`src/report.ts`, attempts: 1): Verification failed: lint (exit 1)
- **task-eslint-src-report-ts-r4** (`src/report.ts`, attempts: 1): Verification failed: lint (exit 1)

## Task Timeline

- `task-eslint-src-webhook-ts` [failed_rolled_back] — started: 2026-12-19 16:14:00 UTC+7 | 2026-12-19T09:14:00.164Z | finished: 2026-12-19 16:20:31 UTC+7 | 2026-12-19T09:20:31.624Z
- `task-eslint-src-webhook-ts-r2` [failed_rolled_back] — started: 2026-12-19 17:01:03 UTC+7 | 2026-12-19T10:01:03.247Z | finished: 2026-12-19 17:06:51 UTC+7 | 2026-12-19T10:06:51.490Z
- `task-eslint-src-webhook-ts-r3` [failed_rolled_back] — started: 2026-12-19 17:26:42 UTC+7 | 2026-12-19T10:26:42.113Z | finished: 2026-12-19 17:32:45 UTC+7 | 2026-12-19T10:32:45.641Z
- `task-eslint-src-webhook-ts-r4` [failed_rolled_back] — started: 2026-12-19 19:34:21 UTC+7 | 2026-12-19T12:34:21.520Z | finished: 2026-12-19 22:38:39 UTC+7 | 2026-12-19T15:38:39.796Z
- `task-eslint-src-currency-ts` [completed] — started: 2026-12-19 16:20:31 UTC+7 | 2026-12-19T09:20:31.625Z | finished: 2026-12-19 16:28:44 UTC+7 | 2026-12-19T09:28:44.258Z
- `task-eslint-src-retry-ts` [failed_rolled_back] — started: 2026-12-19 16:28:44 UTC+7 | 2026-12-19T09:28:44.259Z | finished: 2026-12-19 16:34:09 UTC+7 | 2026-12-19T09:34:09.841Z
- `task-eslint-src-retry-ts-r2` [failed_rolled_back] — started: 2026-12-19 17:06:51 UTC+7 | 2026-12-19T10:06:51.491Z | finished: 2026-12-19 17:11:24 UTC+7 | 2026-12-19T10:11:24.027Z
- `task-eslint-src-retry-ts-r3` [failed_rolled_back] — started: 2026-12-19 17:32:45 UTC+7 | 2026-12-19T10:32:45.642Z | finished: 2026-12-19 18:12:36 UTC+7 | 2026-12-19T11:12:36.694Z
- `task-eslint-src-retry-ts-r4` [failed_rolled_back] — started: 2026-12-19 22:38:39 UTC+7 | 2026-12-19T15:38:39.798Z | finished: 2026-12-20 00:06:47 UTC+7 | 2026-12-19T17:06:47.224Z
- `task-eslint-src-invoice-ts` [failed_rolled_back] — started: 2026-12-19 16:34:09 UTC+7 | 2026-12-19T09:34:09.842Z | finished: 2026-12-19 16:56:17 UTC+7 | 2026-12-19T09:56:17.284Z
- `task-eslint-src-invoice-ts-r2` [failed_rolled_back] — started: 2026-12-19 17:11:24 UTC+7 | 2026-12-19T10:11:24.028Z | finished: 2026-12-19 17:16:29 UTC+7 | 2026-12-19T10:16:29.134Z
- `task-eslint-src-invoice-ts-r3` [failed_rolled_back] — started: 2026-12-19 18:12:36 UTC+7 | 2026-12-19T11:12:36.696Z | finished: 2026-12-19 19:08:38 UTC+7 | 2026-12-19T12:08:38.254Z
- `task-eslint-src-invoice-ts-r4` [failed_rolled_back] — started: 2026-12-20 00:06:47 UTC+7 | 2026-12-19T17:06:47.226Z | finished: 2026-12-20 01:58:44 UTC+7 | 2026-12-19T18:58:44.513Z
- `task-eslint-src-report-ts` [failed_rolled_back] — started: 2026-12-19 16:56:17 UTC+7 | 2026-12-19T09:56:17.285Z | finished: 2026-12-19 17:00:59 UTC+7 | 2026-12-19T10:00:59.836Z
- `task-eslint-src-report-ts-r2` [failed_rolled_back] — started: 2026-12-19 17:16:29 UTC+7 | 2026-12-19T10:16:29.135Z | finished: 2026-12-19 17:21:38 UTC+7 | 2026-12-19T10:21:38.586Z
- `task-eslint-src-report-ts-r3` [failed_rolled_back] — started: 2026-12-19 19:08:38 UTC+7 | 2026-12-19T12:08:38.255Z | finished: 2026-12-19 19:15:32 UTC+7 | 2026-12-19T12:15:32.923Z
- `task-eslint-src-report-ts-r4` [failed_rolled_back] — started: 2026-12-20 01:58:44 UTC+7 | 2026-12-19T18:58:44.519Z | finished: 2026-12-20 03:27:49 UTC+7 | 2026-12-19T20:27:49.410Z
