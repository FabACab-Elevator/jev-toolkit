# jev-toolkit

Kevan's personal decision layer built on [Jev](https://typesafe.ai/blog/introducing-system-one-models-and-jev), TypeSafe's "System One" model. You send Jev a situation and typed questions. It answers every question in one parallel pass in about 70–500 ms, for $0.042 per 1M input tokens (output is free).

Question types:

- **Choice** picks one option and returns probabilities.
- **Score** places the input on an ordered rubric.
- **Noul** returns P(yes).

Jev never writes text or code. The split used throughout this toolkit:

- An **LLM** (Claude or Codex) does the writing and the code.
- **Jev** routes, scores, gates and checks "done".
- **Code** handles anything exact: deploy rules, counts, dates and thresholds.

This is separate from Jolted on purpose: nothing here ships in the product.

## Setup

```bash
git clone https://github.com/kp8896/jev-toolkit ~/jev-toolkit
cd ~/jev-toolkit && npm install
export TYPESAFE_API_KEY=...   # in your shell profile, never in a file in this repo
```

Nothing calls Jev without `TYPESAFE_API_KEY`. `JEV_ENABLED=0` is the kill switch, and `JEV_MODEL` pins the model (default `jev-1.13.0`). When Jev is unavailable, every tool falls back to a human route.

## Tools

| Command | What it does |
|---|---|
| `node dispatch.mjs "job text"` | **Jevopus router.** Picks the worker (`opus-deep`, `sonnet-routine`, `haiku-mechanical`, `codex-ui`, `jolted-parametric`, `jon`, `kevan-review`), the effort level and the risk flags in one call. Code then decides the route. Shadow mode by default; `--active` writes `queue/<route>/<id>.json` with a paste-ready prompt. Job text can also be piped in on stdin. |
| `node verify.mjs --goal "..." --tests out.txt --pr-body pr.md` | **"Is it done?"** Code first checks that tests ran and passed and that the four Jolted PR sections are present. Then Jev judges goal coverage, scope creep and never-list hits. Prints `ready`, `fix` or `human`. |
| `npm run eval` | Runs the router on `examples/jobs.json` (25 labeled jobs) and prints routing accuracy, latency and cost. |
| `node bench-sheetgoods.mjs --file items.json` | Compares Jev with labeled sheet-goods items. Jolted's fixtures are at `functions/src/erp-read/fixtures/sheet-goods-samples.json`. |
| `node ask.mjs <lane> [--backend jev\|clef\|haiku]` | Asks one **lane** about one item read from stdin (plain text or `{"text": ...}`) and prints the verdict as JSON. Same answers shape on every backend. Runs beside the box's `jev-ask`; it doesn't replace it. |
| `node label.mjs <lane> [--limit 150]` | Shows logged items one at a time (never the model's verdict) and saves your label to `labels/<lane>.jsonl`. Needs text logging on for the lane. |
| `node replay.mjs <lane> --labels labels/<lane>.jsonl --backends jev,clef,haiku` | Scores each backend against your labels on the held-back half and prints one table: agreement with a 95% interval, critical misses, name-swap flips, Brier, latency, cost, and PASS / FAIL / TOO FEW against the lane's bar. |
| `npm test` | Offline tests: no key, fetch and the Anthropic client are stubbed. |

Every question and threshold lives in `questions.mjs`. Decisions are logged to `log.jsonl` (gitignored): model, tokens, latency, cost and answers. State is never logged.

## Lanes, backends and the replay harness

A **lane** is one decision the fleet makes over and over, written once in `lanes/<name>.mjs`: its data class (`public` or `private`), its typed questions, the code that turns answers into a verdict, the miss that matters most, and the **bar** it must pass before anything acts on it. All 11 of the box's lanes are here. Each `lanes/<name>.mjs` wraps the box's own use case in `use-cases/<name>/usecase.mjs` (`fromUseCase` in `lanes/index.mjs`), so `ask`, `label` and `replay` run the exact wording and thresholds the box runs, and a replay compares straight with the box's shadow logs. Only `danny-relevance` and `joey-relevance` are public; the other nine are private, so the `jev` backend never sees them here. `solidcraft-inputs` reads SolidCraft's finishes catalog at `/workspace/solidcraft/qc_gen/catalog/finishes.json`; where that file is missing (anywhere but the box) it offers only its seven built-in finishes, so a replay there differs from the box on finish questions.

## The box's jev-ask

`use-cases/`, `lib/` and `bin/jev-ask` are the agent box's shadow-mode `jev-ask`, imported byte for byte on 2026-12-09 ([BOX-EXPORT.md](BOX-EXPORT.md) has every file's box path and sha256). This repo is now their source. In this repo `lib/jev-ask.mjs` reads lanes from `use-cases/` and the client from `client.mjs`; shadow logs stay in `$JEV_HOME/shadow-logs` (default `~/jev/shadow-logs`). The box still runs its own copies until someone points its `~/.local/bin/jev-ask` at this repo's `bin/jev-ask` from a `~/jev/jev-toolkit` checkout. Change a lane here, by PR, and never on the box. Lanes changed here since the import (see `git log use-cases/`) no longer match the box's copies until the box runs from this repo.

**Text for labeling on the box (2026-12-15).** `bin/jev-ask` sets `JEV_LOG_TEXT=danny-relevance,joey-relevance` unless it's already set. For those two public lanes, `lib/jev-ask.mjs` also writes each item's text, the bot's own call (`--bot-call`) and the model's verdict to `text-log/<lane>.jsonl` under `JEV_LOG_DIR` (default: the checkout), the file `label.mjs` reads. A private lane never writes text, whatever `JEV_LOG_TEXT` says. Set `JEV_LOG_TEXT=0` to stop it.

**Backends** (`backends.mjs`) all take the same questions and return Jev-shaped answers:

| Backend | What it calls | May see |
|---|---|---|
| `jev` | TypeSafe Jev, `TYPESAFE_API_KEY` | Public lanes only (the 2026-10-17 exception) |
| `clef` | Clef through SGLang's Jev-compatible `POST {CLEF_BASE_URL}/v1/systemone`; model `CLEF_MODEL` (default `Cloudflare/clef-flash`) | Any lane when `CLEF_BASE_URL` is this machine, a private LAN or the tailnet. Any other host: public lanes only, and only with `CLEF_EXTERNAL_OK=1`, which needs its own dated exception first |
| `haiku` | Claude Haiku 5.5 through `@anthropic-ai/sdk` (`ant auth login`, or `ANTHROPIC_API_KEY`), schema-constrained JSON | Any lane |

The gate fails closed: a lane without a data class counts as private. `JEV_ENABLED=0` still turns every backend off, and a gated or failed call returns the lane's fallback verdict so a person decides.

Haiku's probabilities are its own estimate, not a calibrated readout; the replay's Brier line is there to check that. The Clef endpoint path and body come from the Clef-flash model card (SGLang); serving it needs an NVIDIA GPU, which is untested here.

**Decision log** (`decision-log.mjs`): each `ask.mjs` call appends to `decisions/<lane>.jsonl` with the input's sha256 and length, never the text. Text is kept only for lanes named in `JEV_LOG_TEXT` (`1` for all, or a comma list), in `text-log/<lane>.jsonl` on this machine. `node ask.mjs --purge-text` drops text older than `JEV_TEXT_RETENTION_DAYS` (default 30); run it from cron. `decisions/`, `text-log/`, `labels/` and `replays/` are gitignored.

**The loop:** turn text logging on for a public lane, let it collect, label 150 or more items with `label.mjs`, then run `replay.mjs` on all three backends. Rows split by a hash of their text, about half each: reword questions using the tune half only, and read only the holdout score. A run with `--all` never passes: it reports NOT QUALIFYING. A lane moves from log-only to acting only when a backend passes its bar there.

## Optional Claude Code hooks

To use the hooks, copy the entries from `hooks/settings.example.json` into your **user** settings (`~/.claude/settings.json`), not a shared project's settings.

- **`hooks/guard.mjs` (PreToolUse, Bash)** enforces the Jolted AGENTS.md never-list:
  - It denies bare `firebase deploy`, `--only functions` with no function name, pushes to `main`, `gh pr merge`, and `git add` of `.env` or service-account files.
  - It asks before other deploys.
  - It only matches the command actually being run. Text inside `echo` or `grep`, and heredoc bodies, is ignored.
  - With `JEV_HOOKS=shadow`, it also logs Jev's risk read. With `JEV_HOOKS=active`, that risk read can escalate a command to "ask".
  - It never auto-allows anything.
- **`hooks/done.mjs` (Stop)** runs only with `JEV_HOOKS` set. It logs a Jev done-verdict for the session and never blocks.

## Rollout

1. Run `npm run eval`. Correct `examples/jobs.json` wherever it routes wrong.
2. Use `dispatch.mjs` in shadow mode on real ClickUp tasks and Outlook requests for a week.
3. Only then switch to `--active` and `JEV_HOOKS=active`.
4. Re-run the eval after any change to `questions.mjs` or a model upgrade.
