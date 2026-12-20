# Night Crew — Autonomous Overnight Tech-Debt & Dependency Shift

**Built for the [WeMakeDevs Night Shift Hackathon](https://www.wemakedevs.org/hackathons/nightshift) (Sonar × Future AGI).**

Night Crew is a crash-safe, 5-agent engineering crew powered by **Omega** (`@future-agi/omega-core` & `@future-agi/omega-sdk`) and **Tirion** (Sonar's coding agent) that works overnight while you sleep: it audits a TypeScript codebase via **SonarQube Cloud** + local static analysis, ranks findings, fixes each issue in an isolated `git worktree` using headless **Tirion** with a **verifier-feedback repair loop**, verifies tests/typecheck/lint/Sonar Quality Gate, opens review-ready PRs (the v2 shift merges a PR only after GitHub Actions and the live SonarQube Cloud PR Quality Gate both pass), and leaves an actionable **Morning Report** ("Needs You This Morning" + Per-File Outcome in Markdown & self-contained HTML) by sunrise.

The original Dec 19 shift ran at **$0 LLM cost** on local **Ollama (`qwen3:4b`)**. The Dec 20–21 v2 shift used Tirion with **`gpt-5.4-mini`** under a hard budget cap; see the v2 results below.

---

## v2 Upgrade Results (real codebase, live SonarQube Cloud PRs) — 20–21 Dec 2026

**Target codebase:** `target/` is a vendored snapshot of the real MIT library [unjs/ufo](https://github.com/unjs/ufo) plus the real MIT TOML library smol-toml under `target/src/toml/` (see [target/README.md](./target/README.md)). SonarQube Cloud scans `target/src` for real.

**Honest timeline of shift `shift-2026-12-20T15-00-30-033Z`:**
- Started **20 Dec 2026 22:00:30 (UTC+7)** as a paced 6.25h window (deadline 21 Dec 04:15:30 UTC+7).
- Slots 1–3 ran on schedule and merged PR #2, #3 and #4, each after GitHub Actions `success` and live SonarQube Cloud PR Quality Gate `OK` with `pr_new_issues=0`.
- Last log line before the gap: **20 Dec 2026 23:18:22 (UTC+7)** — "Slot #3 complete; sleeping 2168s". The Night Crew process (PID 2433793) was **not running** when checked at **21 Dec 04:30 (UTC+7)**, and no slot #4 was ever logged. **This was not one uninterrupted 6.25h run.** The shift log records no crash, error, or OOM from Night Crew itself, so the cause of the stop is not proven here.
- At **21 Dec 2026 04:32:39 (UTC+7)** the shift was resumed from its SQLite checkpoint: `RESUMED from checkpoint: ... completed=3 skipped=[...3 tasks...]`. The 3 already-merged tasks were skipped, and the remaining tasks ran to completion at **04:41:53 (UTC+7)**.

**Results (verified live on GitHub and SonarQube Cloud on 21 Dec 2026, ~04:45 UTC+7):**
- **8 of 9 planned tasks completed**, 1 rolled back, 1 crash resume. Shift API spend: **$0.1317 / $1.30 cap** ([runs/v2/cost-ledger.json](./runs/v2/cost-ledger.json)).
- **8 pull requests merged by the v2 shift**: [#2](https://github.com/tungbengpx1234-prog/night-crew/pull/2), [#3](https://github.com/tungbengpx1234-prog/night-crew/pull/3), [#4](https://github.com/tungbengpx1234-prog/night-crew/pull/4), [#5](https://github.com/tungbengpx1234-prog/night-crew/pull/5), [#6](https://github.com/tungbengpx1234-prog/night-crew/pull/6), [#7](https://github.com/tungbengpx1234-prog/night-crew/pull/7), [#8](https://github.com/tungbengpx1234-prog/night-crew/pull/8), [#9](https://github.com/tungbengpx1234-prog/night-crew/pull/9). The earlier live smoke test [PR #1](https://github.com/tungbengpx1234-prog/night-crew/pull/1) was also merged through the same gate, so **9 Night Crew PRs** are merged in total.
- SonarQube Cloud open issues on `main`: **10 before PR #1 → 9 at v2 shift start → 0 now**. Quality Gate **OK**, coverage **85.8%**, 0 bugs, 0 vulnerabilities, 0 code smells, **0 open issues in Night Crew's own `src/`**. GitHub Actions `CI & SonarQube Quality Gate` on `main` (`153af61`): **success**.
- The rolled-back task (`src/toml/stringify.ts` line 87, `typescript:S7773`) ended with "Tirion produced an empty diff". PR #9 had already replaced **both** remaining `isNaN` calls in that file (lines 87 and 102) with `Number.isNaN`, which is why the next scan shows 0 open issues.
- Pull-the-plug proof: [runs/pull-the-plug-proof.log](./runs/pull-the-plug-proof.log). A real `kill -9` hit the process while task 2 was in flight; resume recovered from the Omega checkpoint, skipped completed task 1, and finished **2/2** tasks (cost $0.0194).
- Local verification after the shift: Night Crew **32/32 tests passing** (8 files, 82.54% line coverage), lint 0 errors (6 complexity warnings), typecheck clean; target suite **641 passed, 12 skipped**.

**Report caveat:** the generated [runs/v2/morning-report.md](./runs/v2/morning-report.md) still labels merged PRs as "awaiting human review" / "nothing was merged automatically", and its per-file table marks `src/toml/stringify.ts` as fixed even though that file's last task rolled back. The log and GitHub PR states above are the accurate record: PRs #2–#9 were merged automatically only after CI and the SonarQube PR gate passed.

**v2 artifacts (unmodified copies):**
- Full shift log including the resume: [runs/v2/night-shift.log](./runs/v2/night-shift.log) and console capture [runs/v2/night-shift-v2.stdout.log](./runs/v2/night-shift-v2.stdout.log)
- Snapshot taken at the 04:30 check, before the resume (ends at 23:18:22 UTC+7): [runs/v2/interrupted-snapshot-2318/](./runs/v2/interrupted-snapshot-2318/)
- Morning report: [runs/v2/morning-report.md](./runs/v2/morning-report.md) / [runs/v2/morning-report.html](./runs/v2/morning-report.html)
- Cost ledger: [runs/v2/cost-ledger.json](./runs/v2/cost-ledger.json)
- Tirion transcripts: [runs/v2/tirion/](./runs/v2/tirion/), patches: [runs/v2/patches/](./runs/v2/patches/)

## Architecture

```mermaid
flowchart TD
    A[Shift Start / Resume<br/>PID Lock + Stale Worktree Cleanup] --> B[1. Scout Agent<br/>SonarQube Cloud API Target-Scoped + Local ESLint]
    B --> C[2. Planner Agent<br/>Severity, Density & Source Scoring]
    C --> D[(SQLite Durable Ledger<br/>+ Omega SqliteWorkflowRunStore)]
    D --> E[3. Fixer Agent<br/>Isolated git worktree + Headless Tirion]
    E --> F[4. Verifier Agent<br/>npm test + tsc + eslint + Sonar Gate]
    F -->|All Checks Pass| G[Commit Branch / Open Idempotent PR<br/>Never Auto-Merges]
    F -->|Check Fails & Rounds Left| R[Verifier-Feedback Repair Loop<br/>Exact Failure Excerpt -> Tirion]
    R --> E
    F -->|Retries Exhausted| H[Clean Rollback + Persist Failure Note]
    G --> I[5. Reporter Agent<br/>Omega + Ollama qwen3:4b]
    H --> I
    I --> J[runs/morning-report.md<br/>runs/morning-report.html<br/>runs/night-shift.log]
```

### Key Engineering Capabilities

- **Verifier-Feedback Repair Loop (`src/feedback.ts`, `--repair-rounds 2`):** When a Tirion edit fails Vitest, `tsc`, ESLint, or SonarQube, Night Crew keeps the isolated worktree alive for up to `maxRepairRounds` targeted repair rounds, feeding the exact failing verifier output back to Tirion instead of blindly retrying. Across watch cycles, compact failure notes persist in `<runDir>/feedback/<findingId>.json` so later retries never repeat prior mistakes.
- **Target-Scoped SonarQube Cloud Integration (`src/sonar.ts`, `src/cli.ts`, `src/agents.ts`):** Reads the public SonarQube Cloud Quality Gate (`tungbengpx1234-prog_night-crew`) by default without requiring a token (disable with `SONAR_PROJECT_KEY=off`), scopes Sonar issues strictly to the `--target` directory so Night Crew's own source files never pollute target tasks, and fixes Sonar `S8786` backtracking regex smells via `stripTrailingSlashes()`.
- **Actionable Morning Handover (`src/report.ts`):** Collapses multi-attempt task logs into a **Needs You This Morning** checklist and **Per-File Outcome** table (`FIXED & VERIFIED` vs `NEEDS YOU`) with exact commit/PR references and root causes.
- **Crash-Safe Durability:** Uses Omega's `SqliteWorkflowRunStore` + `workflowRunStoreToolJournal` alongside an idempotent SQLite ledger, PID lock, and stale worktree pruning so `kill -9` recovery skips completed tasks with zero duplicated work.

### How Omega, Tirion, and SonarQube Work Together

| Layer | Technology | Role in Night Crew |
| --- | --- | --- |
| **Orchestration & Durability** | **Omega** (`SqliteWorkflowRunStore`, `workflowRunStoreToolJournal`, `AgentWorkflowRunner`, `defineWorkflow`, `chatCompletionsModel`) | Checkpoints every workflow superstep to SQLite and drives the 5-agent crew (`Scout`, `Planner`, `Fixer`, `Verifier`, `Reporter`). |
| **Autonomous Code Fixing** | **Tirion CLI** (`tirion --cd <worktree> --format jsonl --prompt ...`) | Executes each targeted code fix and verifier-guided repair round inside an isolated `git worktree` on a deterministic branch (`night-crew/fix-<findingId>`) and saves raw JSONL transcripts. |
| **Code Quality & Gate** | **SonarQube Cloud** + ESLint + TypeScript + Vitest | `main` is scanned by SonarQube Cloud via GitHub Actions (`sonar-project.properties`); `Scout` pulls target-scoped Sonar issues and `Verifier` enforces tests, typecheck, lint, and Sonar Quality Gate before committing or opening any PR. |

---

## Quick Start (Local $0 Ollama Setup for Judges)

### Prerequisites
- **Node.js 22+** (uses built-in `node:sqlite`, zero native compilation)
- **Ollama** running locally on `http://127.0.0.1:11434` with `qwen3:4b` (`ollama pull qwen3:4b`)
- **Tirion CLI** installed and configured to use Ollama `qwen3:4b` (see `~/.tirion/config/user-settings.toml`)

### Install, Build & Verify
```bash
npm ci
npm run lint
npm run typecheck
npm run build
npm run test:coverage
```
Current local verification: **7/7 test suites, 29/29 tests passing, 90.89% statement/line coverage** (100% on `src/feedback.ts` and `src/report.ts`).

### Run a Shift
```bash
# Run against the bundled target/ service (local branches + patches, 2 verifier-feedback repair rounds)
node dist/cli.js start --target target --run-dir runs --max-tasks 5 --repair-rounds 2

# Resume an interrupted shift cleanly from SQLite checkpoint
node dist/cli.js resume --target target --run-dir runs

# Inspect current shift ledger status
node dist/cli.js status --run-dir runs

# Regenerate Markdown + HTML Morning Reports ("Needs You This Morning" + Per-File Outcome)
node dist/cli.js report --run-dir runs

# Run a 6+ hour unattended overnight shift under the crash-resilient supervisor (auto-resumes after crashes)
./scripts/supervise.sh --target target --duration-hours 6.5 --poll-interval 300
```

### Optional: Custom SonarQube Project & GitHub PR Creation
```bash
export SONAR_PROJECT_KEY="tungbengpx1234-prog_night-crew" # set to "off" to disable live Sonar calls
export SONAR_TOKEN="<your-sonar-token>"                  # optional for public SonarQube Cloud projects
node dist/cli.js start --target target --open-pr
```

---

## Pull-the-Plug Test Reproduction

Verify crash safety yourself at any time:
1. Start a shift:
   ```bash
   node dist/cli.js start --target target --run-dir runs-test --max-tasks 3 &
   PID=$!
   ```
2. Wait until task 1 finishes and task 2 starts (`tail -f runs-test/night-shift.log`), then abruptly kill the process:
   ```bash
   kill -9 $PID
   ```
3. Resume the shift:
   ```bash
   node dist/cli.js resume --target target --run-dir runs-test --max-tasks 3
   ```
4. Inspect `runs-test/night-shift.log`:
   - You will see stale git worktree cleanup, an explicit `RESUMED from checkpoint: ...` line naming the skipped completed task(s) and the exact task being resumed, and zero repeated work on already-completed tasks.
   - See our recorded rehearsal log in `runs/rehearsal-pull-the-plug.log`.

---

## Tools & Development Transparency

In accordance with the Night Shift hackathon rules, here is the honest list of tools used to build and run Night Crew:
- **Tirion CLI (0.5.0.983)** — Primary coding agent used during development (genuine headless JSONL build & review transcripts saved in `docs/tirion-sessions/`) and invoked at runtime by the Fixer agent inside isolated git worktrees.
- **Omega (`@future-agi/omega-core` & `@future-agi/omega-sdk` 1.5.0)** — Agent framework, `SqliteWorkflowRunStore`, `workflowRunStoreToolJournal`, `AgentWorkflowRunner`, and `chatCompletionsModel`.
- **Ollama (0.40.24) + `qwen3:4b`** — Local $0 LLM inference for both Tirion and Omega agents.
- **SonarQube Cloud** — Code quality & Quality Gate verification on `main` and live public gate checks during shifts.
- **Node.js 24, TypeScript 5.8, Vitest 3.2, ESLint 9, GitHub Actions, GitHub CLI (`gh`)** — Build, test, lint, CI, and PR tooling.
- **AI coding assistance** — Used alongside Tirion during scaffolding, testing, and documentation review.

---

## AI Tools Used Besides Tirion

Required disclosure for the WeMakeDevs Night Shift submission form. Besides Tirion, the following AI tools were used:

| AI tool | How it was used |
| --- | --- |
| **Ollama** with **`qwen3:4b`**, served as the custom **`night-crew-qwen3`** model (Modelfile `FROM qwen3:4b`, `num_ctx 16384`, `num_predict 2048`) | Local, **$0** LLM inference. Tirion is configured to use `night-crew-qwen3`, and the Omega-driven Reporter agent calls Ollama locally. No paid LLM API keys were used. |
| **ElevenLabs** (Starter plan) | Natural spoken voiceover narration for the upgraded demo video (replacing the initial `edge-tts` prototype). |
| **AI assistant support** | Architecture planning, verification/review of fixes and run artifacts, and documentation (README, reports). All run results in this README and in `runs/` come from the actual shift logs and were not rewritten by any AI tool. |

---

## Hackathon Artifacts & Links

- **Public Repository**: https://github.com/tungbengpx1234-prog/night-crew
- **Tirion Development Sessions**: [`docs/tirion-sessions/`](./docs/tirion-sessions/)
- **Pull-the-Plug Rehearsal Log**: [`runs/rehearsal-pull-the-plug.log`](./runs/rehearsal-pull-the-plug.log)
- **SonarQube Cloud Dashboard**: [sonarcloud.io — tungbengpx1234-prog_night-crew](https://sonarcloud.io/project/overview?id=tungbengpx1234-prog_night-crew). GitHub Actions CI on `main` runs the SonarQube Cloud scan and enforces **Quality Gate `OK`** (0 bugs, 0 vulnerabilities, 0 security hotspots, 0.0% duplication; latest local test suite achieves **90.89% coverage** across 29 tests). **Honest note:** during the original Dec 19 overnight shift itself, `SONAR_PROJECT_KEY` was unset so the in-process Sonar gate logged `OFFLINE_SKIPPED`; the upgraded CLI now defaults to the public SonarQube Cloud project and `runs/morning-report.{md,html}` regenerated from the real Dec 19 ledger queries SonarQube Cloud live (`OK`).
- **Overnight Shift Run Log (6.2h window, interrupted twice and resumed)**: [`runs/night-shift.log`](./runs/night-shift.log), final reports [`runs/morning-report.md`](./runs/morning-report.md) / [`runs/morning-report.html`](./runs/morning-report.html), Tirion transcripts [`runs/tirion/`](./runs/tirion/), verified patch [`runs/patches/`](./runs/patches/).
  - Shift `shift-2026-12-19T09-13-59-232Z` ran from **19 Dec 2026 16:13:59 (UTC+7)** to **20 Dec 2026 03:27:57 (UTC+7)** and finished with status **COMPLETED** after 3 overnight watch cycles.
  - It was **not one uninterrupted run**. The machine ran out of memory twice on 19 Dec (about 16:34 and about 20:58 UTC+7) and the shift was resumed afterwards. The log records the first recovery at 16:50:18 (UTC+7) as `RESUMED from checkpoint` (morning report: resumes = 1). The second interruption shows up as a stall in the Tirion transcript for `src/webhook.ts` (attempt r4), with no Tirion activity from 19:40 to 22:37 (UTC+7); the Night Crew process itself kept running and did not log a second resume.
  - Honest results: **1 fix verified and committed** (`src/currency.ts`, commit `f2fbd7e` on local branch `night-crew/fix-eslint-src-currency-ts`, test + typecheck + lint PASS), **16 attempts rolled back** (mostly lint failures; `src/webhook.ts` also failed typecheck; `invoice.ts` r4 ended with Tirion timing out), out of 17 tasks over 18 attempts.
- **Demo Video v3 (<=3 min, ElevenLabs voiceover, 2m13s)**: [Night Crew v3 — Real OSS Codebase, Live SonarQube Cloud PR Gate, SIGKILL Recovery (YouTube)](https://youtu.be/QNsSh4v4GWQ)
- **Previous Demo Video v2**: [YouTube](https://youtu.be/kKo5vUBE4FE)

[![Night Crew demo video v3](https://img.youtube.com/vi/QNsSh4v4GWQ/hqdefault.jpg)](https://youtu.be/QNsSh4v4GWQ)

## License

MIT — see [`LICENSE`](./LICENSE).
