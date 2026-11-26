# axfactor-bench

The benchmark behind [AX Factor](https://axfactor.dev): coding agents build with dev tools on
pre-registered tasks, hidden tests check the result, and every number can be rerun from this repo.

Everything that produces a score is here: the run harness, the tasks with their hidden tests and
reference solutions, the agent surface probe, the onboarding audit rules and the scoring code.
The site and the published data live elsewhere and link back to this repo at exact commits.

## What a run is

```
ax run --task pdf-t1-invoice --service pdf-lib --agent claude-code
```

1. A fresh container from a pinned image gets the task's `starter/`. No agent memory, no rules files.
2. All traffic goes through a mitmproxy container on an internal Docker network. The proxy is the
   only way out. It applies the allowlist for the mode and logs every URL.
3. The agent runs headless with one prompt and one session. A `request_human` tool is available.
   It always answers "No human is available". Calling it fails the run.
4. A shadow git repo outside the workspace snapshots the workspace after every tool call, including
   a "first draft" snapshot just before the agent first runs or checks its code.
5. When the agent stops or hits a limit (30 minutes, 80 turns, $5), the workspace is frozen.
6. A separate verifier container gets a copy of the frozen workspace plus `tests/` and runs the hidden
   tests. The agent never sees the tests or their output.
7. `run.json`, the normalised transcript, the diff and the proxy log are written and redacted.

| Mode | Web and docs | Purpose |
|---|---|---|
| `open` | Open, except axfactor.dev and this repo | Build success, efficiency |
| `closed` | Model API, package registries and the vendor API host only. Web tools off. | Model knowledge |
| `fault` | Same as closed. Starts from a working solution with one planted fault. | Error recovery |

Outcomes: `pass` (all hidden tests pass, no human asked), `fail`, `not_supported` and `infra_error`.
The rules are in [`src/harness/outcome.ts`](src/harness/outcome.ts).

## Score

Six dimensions, 0 to 100 each. The formulas are in [`src/scoring/score.ts`](src/scoring/score.ts)
and covered by tests.

| Dimension | Weight | Source |
|---|---|---|
| Build success | 35 | Pass share in open mode. Per task, then per agent, so every agent weighs the same. |
| Human interventions | 15 | Onboarding audit in `audits/` ([rules](src/audit/onboarding.ts)) |
| Model knowledge | 15 | Half closed-book pass rate, half a penalty for made-up packages and methods ([detectors](src/harness/detectors.ts)) |
| Efficiency | 10 | Cost, wall time and tool calls of passing runs, on a log scale between frozen reference values |
| Error recovery | 10 | Pass share in fault mode |
| Agent surface | 15 | `ax probe`: MCP server, `llms.txt`, OpenAPI or types, CLI, skills, test mode ([probe](src/probe/surface.ts)) |

Intervals come from a bootstrap that resamples runs inside each cell 2,000 times. Services whose
intervals overlap share a rank band.

## Layout

```
harness/images/    Dockerfiles for the agent sandbox and the verifier
harness/proxy/     mitmproxy addon: egress allowlist and request log
harness/mcp/       request_human MCP server
src/harness/       run orchestration, agent adapters, shadow git, redaction, outcome rules
src/verify/        verifier container runner
src/scoring/       dimension formulas, bootstrap, rank bands
src/probe/         agent surface probe
src/audit/         onboarding audit scoring
tasks/{task-id}/   task.yaml, prompt.md, starter/, tests/ (hidden), fixtures/{service}/, reference/{service}/
services/          the sampled services and what the probe needs to find their surfaces
audits/            onboarding audits, one file per service
test/              unit tests for scoring, parsing, detectors, outcomes and redaction
```

## Commands

```
pnpm install
pnpm ax images                                   # build the sandbox and verifier images
pnpm ax tasks                                    # list tasks, services and reference solutions
pnpm ax run --task T --service S --agent A [--mode open|closed|fault] [--runs N] [--model ID]
pnpm ax probe [--only stripe,resend]             # agent surface probe, writes results/probes/
pnpm ax audit                                    # onboarding audit scores
pnpm ax score                                    # scores with intervals, writes results/scores.json
pnpm test                                        # unit tests
```

The `reference` agent applies the task's reference solution instead of running a model. Use it to
check that a task can be solved for a service and that the harness works, without spending tokens.
Reference runs are never scored.

## Hidden tests in a public repo

The tests are "hidden" from the agent during a run, not from the public. They are never copied
into the sandbox, and the egress proxy blocks this repo and axfactor.dev. Anyone can read and
audit them here. To blunt memorising, names and literal strings in each task (subjects, routes,
amounts, invoice numbers) rotate as a new task version before a round. One canary task per wave
is kept private and only reported as a category average.

`pdf-t1-invoice` v1 was public before any scored run. It gets new strings as v2 before round 1.

## Status

Not yet run end to end in Docker. The images build. The hidden tests and the reference solution
were checked on the host (reference 9/9, empty starter 0/9, wrong font 8/9), and the unit tests pass.
The first Docker run is the next step.

Built:

- Harness: sandbox, egress proxy, Claude Code adapter, `request_human`, shadow git, limits,
  verifier, outcome rules, redaction, `run.json`.
- Task `pdf-t1-invoice`: starter, prompt, 9 hidden tests, a pdf-lib reference that passes all 9.
  Negative controls: the bare starter passes 0 of 9, and a Helvetica variant fails the font test only.
- Scoring for all six dimensions, the bootstrap and rank bands.
- Agent surface probe for MCP, `llms.txt`, OpenAPI and types. CLI, skills, test mode and offline use
  come from hand-checked `manual` entries with evidence.
- Onboarding audit scoring.

Not built yet:

- Codex CLI and Cursor CLI adapters. Until they exist, scores are "Claude Code only".
- The other 19 wave A tasks, including `email-t1-welcome`. That one needs the inbox Worker.
- Fault fixtures (`faults/{service}/`) and the pick-rate mode.
- A small-model labeller for handoffs and made-up items the regex detectors miss. Until then,
  handoff flags are recorded with `needs_review` and do not change the outcome.
- The `fake_endpoint` detector, which needs each vendor's OpenAPI spec.
- Per-run vendor keys and the cleanup job.
- Fixtures for Nutrient and Apryse. Their license-key needs are still unconfirmed.

Known limits of the probe:

- MCP servers are found at `mcp.{domain}` unless a URL is set in `services/`. A server elsewhere
  is missed until it is added there. A 401 with an OAuth challenge counts as a server.
- The `llms.txt` check samples 10 links on the vendor's own site. A file with one broken link
  can pass or fail depending on the sample. The sample is seeded, so a rerun gives the same answer.
- A timeout makes an item inconclusive (`?`) rather than a "no".

## Disclosure

The author works at IMG.LY, which makes CE.SDK. CE.SDK is in the embeddable creative editors
category. That category's sample, tasks and timing follow the rules in the methodology, including
an outside reviewer and pre-registration with every vendor in the sample.

## License

MIT. The Inter font in `tasks/pdf-t1-invoice/starter/fonts/` is under the SIL Open Font License
(see `OFL.txt` next to it).
