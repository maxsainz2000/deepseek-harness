# dsh-flashteam

`dsh-flashteam` is a model-agnostic collaborative coding swarm plugin for DeepSeek Harness (DSH). It turns one swappable model into a coordinated team: a non-coding Coordinator plans a task DAG, Workers implement isolated tasks in Git worktrees, deterministic gates run the repo's tests, and a fresh-context Verifier accepts or rejects each result before host-controlled integration.

## Requirements

- Node.js 22 or newer
- `pnpm`
- DSH `0.2.3-alpha.2` or newer within the `0.2.3-alpha` line, including `0.2.3-alpha.3`
  (the plugin package pins `0.2.3-alpha.2` peer dependencies)
- A Git repository with a working `git` executable
- A registered DSH subagent provider for Workers and Verifiers

## Install

Install the pinned implementation branch from GitHub with:

```sh
dsh plugin --profile web add 'github:maxsainz2000/deepseek-harness#flashteam-integration&path:dsh-flashteam' --save-exact
```

From the workspace root, add the local package with:

```sh
dsh plugin --profile web add ./dsh-flashteam
```

The package auto-mounts through `cordis.patch.yml`. The npm tarball publishes
`dist`, `cordis.patch.yml`, `README.md`, `LICENSE`, and npm's required
`package.json`.

## How it works

1. `/ft-start <goal>` initializes `.flashteam/`, creates the `flashteam/integration` branch, and activates the Coordinator.
2. The Coordinator submits a task DAG with disjoint `writeScopes`; up to `maxConcurrency` Workers run in isolated worktrees.
3. On task completion, a deterministic evidence gate runs `verifyCommand`. A non-zero exit or a parsed passing-test count of zero (`ZERO-RUN`) is rejected.
4. A fresh-context Verifier reviews the brief, diff, and gate receipt. Review rounds are capped at 3; after the cap, the task is marked `NEEDS_HUMAN`.
5. Verified tasks are squash-merged into `flashteam/integration` when `autoMerge` is enabled. Use `/ft-merge ff` to fast-forward your base branch after review.

Runtime state, briefs, receipts, board events, and worktrees live under `.flashteam/`.

## Configuration

All settings are volatile Cordis schema fields and can be changed without restarting the host.

| Key | Default | Notes |
| --- | --- | --- |
| `model` | `""` | Model ID for Coordinator, Workers, and Verifier. Empty inherits the active session model. |
| `verifierModel` | `""` | Optional Verifier override. Empty reuses `model`. |
| `subagentProvider` | `"spawn"` | Registered DSH subagent provider used for Workers and Verifiers. |
| `maxConcurrency` | `3` | Maximum concurrent Workers; valid range is 1–4. |
| `maxReviewRounds` | `3` | Maximum Verifier rounds before `NEEDS_HUMAN`; hard cap is 3. |
| `workerStallSec` | `180` | Deterministic stall timeout in seconds; minimum 10. |
| `verifyCommand` | `""` | Empty auto-detects `dotnet test`, `pnpm test`, or `pytest -q`. |
| `testCountRegex` | `"(\\d+)\\s+passed"` | Regex whose first capture group is the passing-test count; enforces `ZERO-RUN` rejection. |
| `autoMerge` | `true` | Squash-merge verified tasks into `flashteam/integration`. |

## Slash commands

| Command | Purpose |
| --- | --- |
| `/ft-start <goal>` | Initialize a run and activate Coordinator mode. |
| `/ft-status` | Show task status, review rounds, and active worktrees. |
| `/ft-board [limit]` | Print the latest entries from `.flashteam/board.jsonl`. |
| `/ft-merge [ff]` | Show integration divergence, or fast-forward the base branch with `ff`. |
| `/ft-abort` | Stop Workers, prune worktrees, and preserve state and logs. |

## Tools

| Tool | Role | Purpose |
| --- | --- | --- |
| `ft_plan_submit` | Coordinator | Submit the validated task DAG and briefs. |
| `ft_wait_events` | Coordinator | Wait for board events at zero token cost. |
| `ft_escalate_resolve` | Coordinator | Resolve a task needing human attention. |
| `ft_task_complete` | Worker | Run the deterministic evidence gate for the task. |
| `ft_verdict_submit` | Verifier | Submit a schema-validated `PASS` or `REVISE` verdict. |
| `ft_read_board` | Shared | Read a bounded tail of the board. |

## Development and testing

```sh
pnpm build
pnpm test
```

The Vitest suite includes mocked subagent orchestration and deterministic gate tests, but the live two-task
DSH smoke test from the implementation blueprint has not been run. The automated suite does not replace two
concurrent tasks driven through a mounted DSH profile.

## License

MIT. See [LICENSE](LICENSE).
