# Reproduce a result

You need Docker, Node 22 or later, pnpm and your own agent credentials.

```
git clone https://github.com/JanBussieck/axfactor-bench && cd axfactor-bench
git checkout {commit}            # the commit shown on the run or task page
pnpm install
pnpm ax images                   # builds the pinned sandbox and verifier images
cp .env.example .env             # add your agent key and, if the service needs one, a vendor test key
```

Check that the task works in your setup, without spending tokens:

```
pnpm ax run --task pdf-t1-invoice --service pdf-lib --agent reference
```

This should print `pass`. Then run the agent and score:

```
pnpm ax run --task pdf-t1-invoice --service pdf-lib --agent claude-code --runs 3
pnpm ax score --include-unscoreable
```

`--include-unscoreable` lets runs from a checkout with local changes count. Published runs come
from a clean checkout with the egress proxy on.

## What to expect

- Agents are not deterministic. You will not get the same transcript. Expect the same pass share
  within the published interval.
- A rerun uses your keys and your accounts. Vendor rate limits and regions can differ from ours.
- The egress block on the hidden tests only holds inside the harness. Do not run the agent with
  network access to this repo, or it can read the tests.
- Pin the model with `--model` to compare with a published round. Each run page lists the CLI
  version and model ID.

## Run files

Each run writes `runs/{id}/`:

| File | Content |
|---|---|
| `run.json` | Outcome, tests, tokens, cost, time, tool calls, findings, versions, hashes |
| `transcript.jsonl` | Normalised events: turn, tool_call, tool_result, message, usage, result |
| `prompt.md` | The exact prompt |
| `diff.patch` | Starter to final workspace |
| `logs/proxy.jsonl` | Every request: method, URL, status, allowed or blocked |
| `logs/agent.raw.jsonl` | The agent CLI's own output |
| `workspace/` | The frozen workspace, without `node_modules` |
| `shadow.git/` | A snapshot after every tool call. Kept private: it is not redacted. |

Everything except `shadow.git/` is redacted before it leaves the machine.
