# savant-repo-xray

Map a whole repository in **one** SubQ Savant request: auth paths, architecture, data flows, and security findings. No chunking, no RAG, no retrieval.

**Contest entry: The Contextmaxxing Competition, Best Coding Application.**

## Why this only works with 4M context

Most repo-analysis tools chunk the codebase and retrieve a few files at a time. That works on any model, and it loses the cross-file picture: an auth check in one file, a route in another, a token mint in a third.

`savant-repo-xray` does the opposite. It packs the **entire repo into a single prompt** and asks Savant to map it in one pass. That is only possible because Savant reads up to 4,194,304 tokens in one request, input and output sharing one window.

Demo on a real repo (`chrome-devtools-mcp`, the upstream Chrome DevTools MCP server):

| | |
|---|---|
| Packed files | 381 |
| Packed chars | 3,569,390 |
| Approx prompt tokens (chars/4) | **892,817** |
| Window | 4,194,304 |
| Reserved output (`max_tokens`) | 100,000 |
| Fits? | Yes, with 3,201,487 tokens to spare |
| Estimated input cost | **$0.0893** |

A repo that fills the whole window would cost about $0.40 of input. If the repo does not fit, the tool **fails loudly with exact counts** instead of silently truncating files. See `examples/demo-usage.json` for the full proof file from the demo run.

## Install

Requires Node.js 18+. No dependencies, no build step.

```bash
git clone https://github.com/<you>/savant-repo-xray.git
cd savant-repo-xray
```

## Usage

```bash
# Pack only, count tokens, no API call
node xray.mjs <repo-path> --task auth --out out --dry-run

# Full pipeline with a canned response (no key needed)
node xray.mjs <repo-path> --task auth --out out --mock

# Real run (needs a key)
export SUBQ_API_KEY="..."
node xray.mjs <repo-path> --task auth --out out
```

Flags:

| Flag | Default | Notes |
|---|---|---|
| `--task auth\|arch\|security` | `auth` | Analysis focus |
| `--out <dir>` | `out` | Output directory |
| `--effort low\|high\|max` | `high` | Savant reasoning effort (cannot be turned off) |
| `--max-tokens N` | `100000` | Output allowance; must be > 16000, because reasoning tokens share it and a low cap can end the response before any visible answer |
| `--dry-run` | — | Pack + token count + prompt preview only |
| `--mock` | — | Full pipeline with a canned response, no API call |

## What it produces

In the output directory:

- `pack.txt` — the whole repo, one file per `===== FILE: <path> =====` block
- `prompt.txt` — the exact prompt sent to Savant
- `raw-response.txt` — Savant's raw reply
- `result.json` — validated strict JSON: `entry_points`, `auth_paths`, `data_flows`, `architecture`, `security_findings`, `summary`
- `report.md` — readable markdown report
- `report.html` — static HTML report with an auth-path table and findings list
- `usage.json` — proof: prompt/completion/reasoning/cached tokens, TTFT, total time, cost

## Cost math

Per 1M tokens: input $0.10, cached input $0.01, output $0.50 (reasoning is billed as output).

Demo run: 892,817 input tokens x $0.10/1M = **$0.0893** input. A full 4M-token prompt would be ~$0.40 input, plus output/reasoning at $0.50/1M.

## How the packer decides what to include

- Respects the repo's `.gitignore` (plus built-in skips: `.git`, `node_modules`, `dist`, `build`, lockfiles, binaries, files over 1 MB).
- Includes source files (`.js/.ts/.py/.go/.rs/...`), configs, and docs.
- Counts tokens as `chars / 4` and enforces `prompt tokens + max_tokens <= 4,194,304`. Over cap = exit 1 with exact numbers in `usage.json`.

## Example output

`examples/demo-mock/report.md` (mock run — clearly labelled, contains no real findings):

```markdown
# Repo X-Ray — chrome-devtools-mcp
- Task: `auth` · Mode: `mock` · Model: `subq-savant-1.4`
- Packed files: 381 · Approx prompt tokens: 892,817 / 4,194,304
- Actual tokens: prompt 892817, completion 0, reasoning 0, cached 0
- Cost: $0.0893 · TTFT: 0 ms · Total: 0 ms
```

A real run replaces the mock summary with Savant's actual JSON analysis and real `usage` numbers from the API.

## Live run

A real run over `chrome-devtools-mcp` (383 files) is stored in `examples/demo-live/`:

- Prompt 928,174 tokens · completion 14,088 · reasoning 6,139 · cached 928,128
- TTFT 8.8 s · total 220.7 s · cost **$0.0163**
- Output: 5 entry points, 11 auth paths, 8 data flows, 13 security findings

The API call uses SSE streaming (`stream: true`), so long 4M-context responses are not cut off by client-side body timeouts.

## Contest entry steps

1. Push this repo to a public GitHub repo.
2. Post it on X with the repo link and a demo, tag `@subquadratic`, add `#BuiltWithSavant` `#contest`.
3. Fill in the entry form on https://subq.ai/contextmax with the post and repo links.
4. Deadline: Tuesday, Dec 15, 2026, 11:59 p.m. PT.

## Honesty note

The demos in `examples/demo-dry-run` and `examples/demo-mock` are a `--dry-run` and a `--mock` run. No real Savant API call was made for them (no key was available), so they contain **no real Savant findings**. The token counts and costs are real measurements from the packer. `examples/demo-live` is a real Savant run with real findings. Run it live with `SUBQ_API_KEY` set to get a real analysis.

## License

MIT. See `LICENSE`.
