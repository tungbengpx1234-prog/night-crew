# Night Crew — Autonomous Overnight Tech-Debt & Dependency Shift

**Built for the [WeMakeDevs Night Shift Hackathon](https://www.wemakedevs.org/hackathons/nightshift) (Sonar × Future AGI).**

Night Crew is a crash-safe, 5-agent engineering crew powered by **Omega** (`@future-agi/omega-core` & `@future-agi/omega-sdk`) and **Tirion** (Sonar's coding agent) that works overnight while you sleep: it audits a TypeScript codebase via **SonarQube Cloud** + local static analysis, ranks findings, fixes each issue in an isolated `git worktree` using headless **Tirion** with a **verifier-feedback repair loop**, verifies tests/typecheck/lint/Sonar Quality Gate, opens review-ready PRs (never auto-merging), and leaves an actionable **Morning Report** ("Needs You This Morning" + Per-File Outcome in Markdown & self-contained HTML) by sunrise.

Everything runs at **$0 LLM cost** on local **Ollama (`qwen3:4b`)** — no paid LLM API keys required.

---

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
- **Demo Video (<=3 min)**: [Night Crew — Overnight Maintenance Agent (Sonar Tirion + Future AGI Omega) (YouTube)](https://youtu.be/WN4_RnXOyKg)

[![Night Crew demo video](https://img.youtube.com/vi/WN4_RnXOyKg/hqdefault.jpg)](https://youtu.be/WN4_RnXOyKg)

## License

MIT — see [`LICENSE`](./LICENSE).
