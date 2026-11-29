# FlashTeam — Implementation Blueprint (Architecturally Decided)

**Status:** Locked & Ready for Implementation  
**Target Date:** November 27, 2026  
**Primary Goal:** Build an open-source, model-agnostic, single-model collaborative coding swarm plugin (**`dsh-flashteam`**) that turns **one swappable fast/flash AI model** (e.g., `deepseek-v4.1-flash`, `claude-haiku-4-5`, `gemini-3.6-flash`, or local Ollama/vLLM) into a coordinated, test-gated engineering team achieving flagship-grade output quality without vendor lock-in.

> **No Open Decisions Policy:** Every runtime, language, topology, file schema, hook point, retry cap, merge strategy, and test gate in this document is **architecturally decided**. The next session can proceed directly to Milestone 1 without asking clarifying questions.

---

## 1. Locked Architectural Decisions (ADR Summary)

| Decision Area | Locked Choice | Why This Was Decided (Grounded Evidence) |
| :--- | :--- | :--- |
| **Primary Host Runtime** | **DeepSeek Harness (`@deepseek-ai/dsh` `0.2.3-alpha.2`)** Cordis 4.2 plugin in **TypeScript (ESM, Node 22+, `pnpm`)** | Runs natively on Windows (zero `tmux` dependency), exposes deterministic host waterfalls (`agent/turn-stopping`, `tools/pre-execute`, `session/event`) ([DSH Architecture](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md)), supports any OpenAI/Anthropic-compatible model via `ctx.llm`, and works automatically inside [T3 Code](https://github.com/pingdotgg/t3code) / [`m3code`](https://github.com/MiaAI-Lab/m3code) via `dsh --profile acp`. |
| **Model Strategy** | **Homogeneous Single Model** (`config.model`, defaulting to active session model) across Coordinator, Workers, and Verifier — with an optional `config.verifierModel` override (defaults to `config.model`) | Satisfies single-model flexibility while preventing accidental cloud-model fallback (unlike [`oh-my-pi#2336`](https://github.com/can1357/oh-my-pi/issues/2336)). Context sharding + deterministic test gates compensate for single-model sycophancy ([arXiv:2605.00914](https://arxiv.org/html/2605.00914v1), [DebateCoder](https://aclanthology.org/2025.acl-long.589.pdf)). |
| **Max Concurrency** | **Hard cap: 3 concurrent Workers** (`maxConcurrency: 3`, configurable `1–4`) | Google/MIT scaling laws ([arXiv:2512.08296](https://arxiv.org/html/2512.08296v1)) show reasoning turns scale super-linearly ($T = 2.72(n+0.5)^{1.724}$) with a practical budget ceiling at 3–4 agents; keeps per-worker context `<100K` to avoid Haiku/Flash tier price jumps ([Anthropic Haiku 5.5](https://www.anthropic.com/claude-haiku-5-5)). |
| **Coordination Topology** | **4-Role Event-Driven DAG**: `Coordinator` (non-coding) + `Worker` (1–3 isolated) + `Verifier` (fresh-context adversarial) + `Monitor` (pure TypeScript host watchdog, 0 LLM calls) | Eliminates pure parallel fan-out's **17.2× error amplification** ([arXiv:2512.08296](https://arxiv.org/html/2512.08296v1)) and [AdaptOrch](https://arxiv.org/html/2602.16873v1)'s finding that adaptive topology outweighs model selection by >20×. |
| **Communication Bus** | **Append-only JSONL Board** (`.flashteam/board.jsonl`) + **CAS-locked Task DAG** (`.flashteam/tasks.json`) + **Zero-Token Sleep/Wake** (`EventEmitter` wait gate) | Borrows [`learn-claude-code` `s13`](https://learn-claude-code-ts-green.vercel.app/en/s13/) & [`agtx`](https://github.com/fynnfluegge/agtx) `wait_for_board_change`: zero polling tokens while idle. Hard-rejects `@all` broadcasts ([`mcp_agent_mail_rust`](https://github.com/Dicklesworthstone/mcp_agent_mail_rust)) to prevent reply-all context blowups. |
| **File Isolation** | **Git Worktrees per Task** (`.flashteam/worktrees/<taskId>` on branch `flashteam/<taskId>`) + **Host `tools/pre-execute` `writeScopes` Guard** | Prevents silent overwrites in parallel sessions while restricting each worker strictly to its assigned glob patterns (combining [`HKUDS/ClawTeam`](https://github.com/HKUDS/ClawTeam) worktrees with [`@deepseek-ai/dsh-agent-team`](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/agent-team/README.md) `writeScopes`). |
| **Anti-Sycophancy Gate** | **Host-Executed Deterministic Gate** on `agent/turn-stopping` + **Content-Fingerprint Receipt** (`sha256` of working tree) + **Fresh-Context Verifier** | Solves the 73%–97% homogeneous sycophancy trap ([arXiv:2605.00914](https://arxiv.org/html/2605.00914v1)). Adapts [`dsh-doublecheck`](https://github.com/PerryLink/dsh-doublecheck) log-folding and [`garrytan/gstack`](https://github.com/garrytan/gstack) `gstack-wtree` hash + `ZERO-RUN` test rejection (`tests_ran == 0` = fail). |
| **Bounded Retry Policy** | **Max 3 Verifier Rounds** (Rounds 1–2: resume Worker; Round 3: spawn fresh replacement Worker on same worktree; >3: `NEEDS_HUMAN`) | Prevents infinite fix-loops ([MAST arXiv:2503.13657](https://arxiv.org/html/2503.13657v3)) and clears context rot on Round 3 ([`obra/superpowers`](https://github.com/obra/superpowers)). |
| **Merge Strategy** | **Host-Controlled Serial Integration**: verify `wtreeHash` matches `PASS` receipt → `git merge-tree` dry-run ([`agtx`](https://github.com/fynnfluegge/agtx)) → squash-merge into `flashteam/integration` → full test suite → worktree prune | Workers never touch `main` or delete their own worktrees ([`s13`](https://learn-claude-code-ts-green.vercel.app/en/s13/)). |
| **Externalized Memory** | `.flashteam/STATE.md` (spine), `.flashteam/CONTEXT.md` (single-line `CLASS.subkey=value` predicates), and `docs/solutions/` (compounding trap log) | Combines [`open-gsd/gsd-core`](https://github.com/open-gsd/gsd-core) predicate pinning, [`obra/superpowers`](https://github.com/obra/superpowers) SDD ledger, and [`compound-engineering`](https://github.com/everyinc/compound-engineering-plugin) `docs/solutions/`. |

---

## 2. System Architecture & Data Flow

```text
User Prompt (/ft-start <goal>)
       │
       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ HOST CORDIS PLUGIN (dsh-flashteam) — Deterministic Control Plane        │
│  • State Store: .flashteam/{tasks.json, board.jsonl, STATE.md, ...}     │
│  • Zero-Token Gate: BoardEventBus (EventEmitter + Promise wakeups)      │
│  • Monitor Watchdog: 100% deterministic TS timer (0 LLM tokens)         │
│  • Security Guards: tools/pre-execute (writeScopes + no-subagent)       │
│  • Evidence Runner: agent/turn-stopping (test/lint/build + sha256 hash) │
└───────┬──────────────────────────┬──────────────────────────┬───────────┘
        │                          │                          │
        ▼                          ▼                          ▼
┌───────────────┐        ┌───────────────────┐      ┌─────────────────────┐
│ COORDINATOR   │        │ WORKERS (1..3)    │      │ VERIFIER (1/task)   │
│ (Thin Orch.)  │        │ (Fresh Context)   │      │ (Fresh Context)     │
│ • No src edit │──brief─▶ • Isolated Git    │──diff─▶ • Zero worker chat │
│ • Plans DAG   │        │   worktree        │+rcpt │ • Dual-axis audit:  │
│ • Sleeps on   │◀─event─│ • File-path brief │      │   Spec + Quality    │
│   board bus   │        │ • No subagents    │◀─REV─│ • PASS / REVISE     │
└───────────────┘        └───────────────────┘      └──────────┬──────────┘
                                                               │ PASS
                                                               ▼
                                                    ┌─────────────────────┐
                                                    │ HOST MERGE QUEUE    │
                                                    │ 1. Re-verify sha256 │
                                                    │ 2. git merge-tree   │
                                                    │ 3. Squash merge     │
                                                    │ 4. Full test suite  │
                                                    └─────────────────────┘
```

### Execution Lifecycle (End-to-End State Machine)

1. **Plan & Contract Phase (`/ft-start <goal>`)**:
   - Host creates `.flashteam/` (git-ignored) and integration branch `flashteam/integration` off current `HEAD`.
   - Coordinator reads `.flashteam/CONTEXT.md` and `docs/solutions/` (if present), inspects repo structure (read-only), and calls `ft_plan_submit` to write `.flashteam/tasks.json` (DAG of tasks with `dependsOn`, disjoint `writeScopes`, and `acceptanceCriteria`) plus isolated brief files `.flashteam/briefs/<taskId>.md`.
   - Host validates DAG acyclicity (Kahn's algorithm) and verifies no two parallel-eligible tasks have overlapping `writeScopes`.
2. **Parallel Wave Execution (Zero-Token Coordinator Sleep)**:
   - Host claims up to `maxConcurrency` (3) ready tasks atomically via compare-and-set (`version` integer on `tasks.json`).
   - For each ready task, Host creates `.flashteam/worktrees/<taskId>` (`git worktree add -b flashteam/<taskId> flashteam/integration`), records `baseCommit`, and spawns a fresh-context Worker session via `ctx.subagents` with **only** the brief file path and `CONTEXT.md` predicates.
   - Coordinator calls `ft_wait_events(cursor)` which blocks on `BoardEventBus` at **zero token cost**.
3. **Deterministic Pre-Review Gate (`agent/turn-stopping`)**:
   - When a Worker finishes and attempts to end its turn, the Host `agent/turn-stopping` waterfall executes the configured `verifyCommand` inside the worker's worktree.
   - If exit code `!= 0` OR parsed `testsRan === 0` (`ZERO-RUN` violation), Host **rejects turn stop**, injects the exact truncated `stderr`/`stdout` (last 120 lines), and keeps the Worker iterating inside its own budget (max 3 local fix attempts).
   - Once deterministic checks pass, Host computes `wtreeHash = sha256(git status --porcelain + git diff <baseCommit>..HEAD)` and writes `.flashteam/receipts/<taskId>-<round>.json`.
4. **Fresh-Context Adversarial Verification**:
   - Host spawns a brand-new `Verifier` session with **zero worker conversation history**, passing: (a) `.flashteam/briefs/<taskId>.md`, (b) `git diff <baseCommit>..HEAD`, and (c) `.flashteam/receipts/<taskId>-<round>.json`.
   - Verifier must output a schema-validated JSON `VerifierVerdict` (`PASS` or `REVISE` with `axis: "spec" | "standards" | "tests"` and `file:line` citations).
   - On `REVISE`: Round 1–2 resumes Worker with findings; Round 3 spawns a **fresh replacement Worker** on the same worktree; >3 rounds marks task `NEEDS_HUMAN` and wakes Coordinator.
5. **Host Merge & Compounding Capture**:
   - On `PASS`, Host recomputes `wtreeHash` (rejecting any post-review drift), runs `git merge-tree --write-tree flashteam/integration flashteam/<taskId>` to detect conflicts, squash-merges into `flashteam/integration`, runs the full repo test suite, updates `.flashteam/STATE.md`, removes the worktree, and unblocks downstream DAG tasks.
   - When all tasks reach `DONE`, Coordinator writes a concise trap/pattern note to `docs/solutions/<date>-<slug>.md` (only if at least one `REVISE` or failure occurred) and presents the final diff summary to the user.

---

## 3. Repository & Package Layout (Exact Directory Tree)

```text
dsh-flashteam/
├── package.json                  # ESM, dsh.bundle.patch, engines, scripts
├── tsconfig.json                 # Strict NodeNext ESM, TypeScript 5.8+
├── vitest.config.ts              # Unit + integration tests (real temp git repos)
├── cordis.patch.yml              # Explicit Cordis plugin mount declaration
├── src/
│   ├── index.ts                  # Cordis plugin entry (name, inject, apply)
│   ├── config.ts                 # .volatile() Schema config (DSH 0.2.x compliant)
│   ├── types.ts                  # All TypeScript interfaces & Zod schemas
│   ├── state/
│   │   ├── store.ts              # Atomic JSON/JSONL file store with CAS lock
│   │   ├── dag.ts                # Kahn cycle check, ready-frontier, writeScope overlap check
│   │   └── board.ts              # Append-only board.jsonl + zero-token EventEmitter bus
│   ├── git/
│   │   ├── worktree.ts           # Cross-platform (Win/macOS/Linux) git worktree manager
│   │   ├── fingerprint.ts        # gstack-wtree sha256 working-tree hasher
│   │   └── merger.ts             # git merge-tree dry-run + squash-merge + rollback
│   ├── gates/
│   │   ├── scope-guard.ts        # tools/pre-execute writeScopes + no-subagent guard
│   │   ├── evidence-runner.ts    # agent/turn-stopping test/lint runner + ZERO-RUN check
│   │   └── monitor.ts            # Deterministic 0-token stall/timeout watchdog
│   ├── roles/
│   │   ├── prompts.ts            # Exact Coordinator, Worker, and Verifier system prompts
│   │   ├── orchestrator.ts       # Wave scheduler, worker spawner, 3-round retry state machine
│   │   └── verifier.ts           # Fresh-context Verifier dispatcher + JSON verdict parser
│   └── commands/
│       └── slash.ts              # /ft-start, /ft-status, /ft-board, /ft-abort, /ft-merge
└── tests/
    ├── dag.test.ts               # Acyclicity, CAS contention, writeScope collision tests
    ├── worktree-merger.test.ts   # Real temp git repo worktree + merge-tree + rollback tests
    ├── evidence-runner.test.ts   # ZERO-RUN rejection, sha256 drift detection tests
    └── orchestrator.test.ts      # Mocked ctx.subagents full 3-round REVISE -> PASS flow
```

---

## 4. Exact Data Schemas (`src/types.ts`)

Every file written under `.flashteam/` is validated with Zod at read/write boundaries so a fast model can never corrupt host state:

```typescript
export type TaskStatus =
  | 'PENDING'
  | 'READY'
  | 'IN_PROGRESS'
  | 'VERIFYING'
  | 'REVISING'
  | 'MERGING'
  | 'DONE'
  | 'NEEDS_HUMAN'
  | 'ABORTED';

export interface TaskRecord {
  id: string;                     // e.g. "T-01"
  title: string;
  briefPath: string;              // ".flashteam/briefs/T-01.md"
  dependsOn: string[];            // Task IDs that must be DONE first
  writeScopes: string[];          // Allowed globs, e.g. ["src/auth/**", "tests/auth/**"]
  acceptanceCriteria: string[];   // Concrete testable assertions
  status: TaskStatus;
  branch?: string;                // "flashteam/T-01"
  worktreePath?: string;          // ".flashteam/worktrees/T-01"
  baseCommit?: string;            // 40-char SHA before worker started
  workerSessionId?: string;
  reviewRound: number;            // 0..3 (hard cap = 3)
  lastReceiptPath?: string;
  lastVerdict?: VerifierVerdict;
  updatedAt: string;              // ISO-8601
}

export interface TaskLedger {
  schemaVersion: 1;
  runId: string;
  integrationBranch: string;      // "flashteam/integration"
  version: number;                // Monotonic CAS version counter
  tasks: Record<string, TaskRecord>;
}

export interface BoardEvent {
  seq: number;                    // Monotonic append-only sequence number
  ts: string;                     // ISO-8601
  from: 'host' | 'coordinator' | `worker:${string}` | `verifier:${string}`;
  to: 'coordinator' | `worker:${string}` | `verifier:${string}`; // "@all" strictly forbidden
  kind: 'BRIEF' | 'STATUS' | 'GATE_FAIL' | 'VERDICT' | 'MERGED' | 'STALL' | 'ESCALATE';
  taskId?: string;
  summary: string;                // <= 400 chars (full artifacts live on disk)
  artifactPath?: string;          // Relative path to receipt/diff/brief
}

export interface GateReceipt {
  taskId: string;
  round: number;
  wtreeHash: string;              // sha256(git status --porcelain + git diff base..HEAD)
  verifyCommand: string;
  exitCode: number;
  testsRan: number;               // Parsed from test runner; 0 => ZERO-RUN failure
  durationMs: number;
  stdoutTail: string;             // Last 120 lines max
  stderrTail: string;             // Last 120 lines max
  createdAt: string;
}

export interface VerifierFinding {
  axis: 'spec' | 'standards' | 'tests';
  severity: 'blocker' | 'minor';
  file: string;
  line?: number;
  message: string;
  requiredFix: string;
}

export interface VerifierVerdict {
  taskId: string;
  round: number;
  wtreeHash: string;              // Must match GateReceipt.wtreeHash
  decision: 'PASS' | 'REVISE';
  findings: VerifierFinding[];    // Non-empty required when decision === 'REVISE'
}
```

---

## 5. DeepSeek Harness (`dsh` `0.2.x`) Plugin Wiring & Configuration

### `package.json` Requirements (DSH `0.2.x` Compliant)
- **ESM only**: `"type": "module"`, `"exports": { ".": "./dist/index.js" }`.
- **Auto-mount patch**: Include `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` so `dsh plugin --profile web add <path-or-repo>` registers cleanly.
- **24-hour `pnpm 11` rule**: During installation in DSH Desktop, always install via local path (`dsh plugin --profile web add ./dsh-flashteam`) or `github:<owner>/dsh-flashteam` or `--save-exact` to bypass `pnpm 11`'s 24-hour release-age delay ([`dsh-agent-teams`](https://github.com/NanmiCoder/dsh-agent-teams)).
- **Settings schema (`.volatile()` compliance)**: DSH `0.2.x` deprecates legacy custom settings namespaces in `dsh-host-apiproxy` ([`dsh-doublecheck`](https://github.com/PerryLink/dsh-doublecheck)). Define all settings via Cordis `Schema.object({...})` with `.volatile()` fields:

```typescript
export interface FlashTeamConfig {
  model: string;              // Default "" => inherit active session model
  verifierModel: string;      // Default "" => same as `model` (homogeneous single-model)
  maxConcurrency: number;     // Default 3, min 1, max 4
  maxReviewRounds: number;    // Default 3, min 1, max 5
  workerStallSec: number;     // Default 180 (pure TS watchdog, 0 LLM cost)
  verifyCommand: string;      // Default "pnpm test" (auto-detected if empty: dotnet/pytest/pnpm)
  testCountRegex: string;     // Default "(\\d+)\\s+passed" (enforces ZERO-RUN rejection)
  autoMerge: boolean;         // Default true (squash-merge into flashteam/integration only, never main)
}
```

### Exact Cordis Seams Used (`src/index.ts`)
1. `export const inject = ['sessions', 'tools', 'commands', 'subagents', 'sessionProjections']`
2. **`ctx.commands`**: Registers 5 zero-LLM-turn slash commands:
   - `/ft-start <goal>` — Initializes `.flashteam/`, creates `flashteam/integration`, activates Coordinator mode.
   - `/ft-status` — Renders compact tabular status of all tasks, rounds, and active worktrees directly from `tasks.json`.
   - `/ft-board [limit]` — Prints the last N entries from `.flashteam/board.jsonl`.
   - `/ft-merge` — Fast-forwards or opens diff summary from `flashteam/integration` into the user's base branch after human review.
   - `/ft-abort` — Safely terminates active workers, prunes `.flashteam/worktrees/*`, preserves `STATE.md` and logs.
3. **`ctx.tools.register`**: Exposes **6 minimal tools** (keeping tool-schema token overhead tiny for Flash models):
   - Coordinator-only: `ft_plan_submit`, `ft_wait_events` (zero-token blocking wait on `BoardEventBus`), `ft_escalate_resolve`.
   - Worker-only: `ft_task_complete` (triggers deterministic gate).
   - Verifier-only: `ft_verdict_submit` (validates `VerifierVerdict` Zod schema).
   - Shared read-only: `ft_read_board` (reads bounded tail of `board.jsonl` by cursor).
4. **`ctx.tools.guard` (`tools/pre-execute`)**:
   - **Coordinator guard**: Blocks `write_file` / `edit_file` / mutating shell commands on repository source paths (Coordinator is strictly non-coding).
   - **Worker guard**: (a) Blocks `subagent` spawning (No-Subagents Contract); (b) Checks every target path of `write_file` / `edit_file` against the task's `writeScopes` globs (normalizing Windows `\` to `/`) and rejects out-of-scope edits immediately; (c) Rejects `git checkout main`, `git worktree remove`, or `git push`.
5. **`agent/turn-stopping` waterfall**:
   - Intercepts Worker turn completion, runs `evidence-runner.ts`, enforces `exitCode === 0 && testsRan > 0`, hashes the worktree (`wtreeHash`), writes `GateReceipt`, and either bounces the Worker back with `stderrTail` or advances the task to `VERIFYING`.
6. **`ctx.sessionProjections`** (async-compatible with DSH `0.2.2+`):
   - Publishes a compact `<120-char` status line (`FlashTeam · 2/4 done · 1 verifying · 0 blocked`) for the DSH Web UI sidebar.

---

## 6. Locked Role System Prompts (`src/roles/prompts.ts`)

1. **Coordinator Prompt Rules**:
   - *"You are the FlashTeam Coordinator. You NEVER edit source files directly. Read `.flashteam/CONTEXT.md` and `docs/solutions/` first. Decompose the user goal into 2–6 small, independently testable tasks with strictly non-overlapping `writeScopes`. Write each task brief to `.flashteam/briefs/<id>.md` with concrete acceptance criteria and public seam definitions. Submit the DAG via `ft_plan_submit`, then call `ft_wait_events` to sleep until host events arrive."*
2. **Worker Prompt Rules**:
   - *"You are FlashTeam Worker `<taskId>` operating in isolated worktree `<worktreePath>`. Read ONLY your brief at `<briefPath>` and the pinned predicates in `.flashteam/CONTEXT.md`. Follow Seam-First TDD: write or update a failing test at the public boundary before modifying implementation code. You may only modify files matching `<writeScopes>`. Do not spawn subagents. Commit clean checkpoints as you work. When done, call `ft_task_complete`."*
3. **Verifier Prompt Rules**:
   - *"You are the FlashTeam Adversarial Verifier. You have NO access to the worker's chat history—judge strictly from evidence. Audit two axes: (1) Spec Compliance against `<briefPath>` acceptance criteria, and (2) Code Quality & Test Integrity (reject tautological/junk tests, unhandled edge cases, or scope creep). Verify that the attached deterministic `GateReceipt` shows `exitCode: 0` and `testsRan > 0`. Output ONLY a valid `ft_verdict_submit` call with `PASS` or `REVISE` and exact `file:line` citations."*

---

## 7. Cross-Platform Windows & Git Worktree Build Notes

Because the primary developer environment is **Windows** (alongside macOS/Linux compatibility):
- **Path Normalization**: Always normalize paths with `path.posix.normalize(p.replace(/\\/g, '/'))` before matching `writeScopes` globs (`picomatch`).
- **Worktree Creation & Cleanup**: Use `execFile('git', ['worktree', 'add', '-b', branch, worktreePath, integrationBranch], { cwd: repoRoot, windowsHide: true })` — never shell-interpolated strings. On cleanup, run `git worktree remove --force <path>` followed by `git worktree prune` and handle Windows `EBUSY` file-handle locks with a 3× exponential retry (`200ms`, `600ms`, `1500ms`).
- **Auto-Detect `verifyCommand`** (when `config.verifyCommand === ""`):
  1. `*.sln` or `*.csproj` / `*.vbproj` present → `dotnet test --nologo` (regex: `Passed:\s*(\d+)`)
  2. `package.json` with `scripts.test` → `pnpm test` (regex: `(\d+)\s+passed`)
  3. `pyproject.toml` / `pytest.ini` → `pytest -q` (regex: `(\d+)\s+passed`)
- **Zero-Sandbox Warning**: Git worktrees isolate files, not OS process permissions ([Kimi Code Docs](https://moonshotai.github.io/kimi-code/en/customization/agents)). For untrusted repos, run `dsh` inside Docker/WSL2 container isolation.

---

## 8. 5-Milestone Implementation Plan (For Next Session)

Execute these 5 milestones sequentially; every milestone has an explicit automated exit gate before advancing:

1. **Milestone 1 — Project Scaffold, Config & State Engine (`src/types.ts`, `src/config.ts`, `src/state/*`)**
   - Initialize `dsh-flashteam` with `package.json`, `tsconfig.json`, `vitest.config.ts`, `cordis.patch.yml`, `zod`, and `picomatch`.
   - Implement atomic `store.ts` (temp-file + rename + CAS `version` increment), `dag.ts` (Kahn cycle detector + `writeScopes` pairwise overlap validator), and `board.ts` (append-only `board.jsonl`, `@all` rejection, `EventEmitter` zero-token `waitForEvent(cursor)`).
   - **Exit Gate**: `pnpm test tests/dag.test.ts` passes (`>= 8` unit tests, 0 TypeScript errors).
2. **Milestone 2 — Git Worktree, Content Fingerprint & Safe Merger (`src/git/*`)**
   - Implement `worktree.ts` (Windows-safe `execFile` + `EBUSY` retry), `fingerprint.ts` (`sha256` of `git status --porcelain` + `git diff <base>..HEAD`), and `merger.ts` (`git merge-tree --write-tree` conflict check + squash-merge into `flashteam/integration` + rollback on post-merge test failure).
   - **Exit Gate**: `pnpm test tests/worktree-merger.test.ts` passes against real ephemeral `git init` temp repos (testing clean merge, conflict detection, and post-review hash drift rejection).
3. **Milestone 3 — Deterministic Gates & Zero-Token Watchdog (`src/gates/*`)**
   - Implement `scope-guard.ts` (`tools/pre-execute` glob enforcement + Coordinator no-write + Worker no-subagent), `evidence-runner.ts` (`agent/turn-stopping` test execution + `ZERO-RUN` rejection + `GateReceipt` writer), and `monitor.ts` (180s stall timer emitting `STALL` to `BoardEventBus`).
   - **Exit Gate**: `pnpm test tests/evidence-runner.test.ts` verifies `exitCode !== 0`, `testsRan === 0`, and out-of-scope edits are all deterministically blocked.
4. **Milestone 4 — Orchestrator, Verifier & Role Prompts (`src/roles/*`)**
   - Implement `prompts.ts`, `verifier.ts` (fresh-context session builder + Zod `VerifierVerdict` enforcement), and `orchestrator.ts` (3-worker wave scheduler, 3-round bounded fix loop with Round 3 fresh-worker respawn, `NEEDS_HUMAN` escalation, `STATE.md` updater, `docs/solutions/` writer).
   - **Exit Gate**: `pnpm test tests/orchestrator.test.ts` passes full mocked E2E lifecycle: 3 parallel tasks → 1 `PASS` + 1 `REVISE→PASS` + 1 `3×REVISE→NEEDS_HUMAN` → serial merge.
5. **Milestone 5 — Cordis Entrypoint, Slash Commands & Live DSH Smoke Test (`src/index.ts`, `src/commands/slash.ts`)**
   - Wire all hooks into `src/index.ts`, implement `/ft-start`, `/ft-status`, `/ft-board`, `/ft-merge`, `/ft-abort`, build (`pnpm build`), mount into local `dsh` (`dsh plugin --profile web add ./dsh-flashteam`), and run a live 2-task smoke test on a single Flash model.
   - **Exit Gate**: Full `pnpm test` green, `pnpm build` clean, `/ft-start` executes 2 parallel worktree tasks through Verifier and lands cleanly on `flashteam/integration`.
