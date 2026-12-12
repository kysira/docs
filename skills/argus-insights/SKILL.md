---
name: argus-insights
description: Pull and summarise Kysira Argus decision logs from Google Cloud Logging for one environment/app — top attack signals, blocked vs allowed (or would-have-blocked in shadow mode), scoring latency, degraded/fail-open events, and notable paths. Read-only. Use when the user asks what Argus is seeing, how it is performing, whether it is ready to go active, or wants an attack/traffic summary for a GCP environment.
license: Proprietary — Kysira Corporation
compatibility: Needs the gcloud CLI authenticated as the user (roles/logging.viewer on the project), jq, python3, and bash. GCP only today; AWS is a stub.
metadata:
  product: argus
  cloud: gcp
---

# Argus insights (GCP, read-only)

Summarises what `kysira-ext-proc` has decided over a time window. It only **reads** Cloud Logging
as the user; it never changes cloud resources and never impersonates a service account.

Target is `<env/app>`, e.g. `prod/api` (the same form `argus-install` uses). `env` selects the
ext-proc service name: `default` → `kysira-ext-proc`, anything else → `kysira-ext-proc-<env>`.
Override with `--service` if the service is named differently.

## Hard rules

1. **Only report numbers that appear in the generated reports.** Do not estimate, extrapolate, or
   infer metrics (no "requests per second" unless the report states it, no cost, no trends the
   data does not show). If a number is missing or a section is empty, say so.
2. **Respect truncation.** If a report says the read hit its limit, state that the figures cover
   only part of the window and offer a re-run with a higher `--limit` (and `--shards 8` for
   multi-million-row windows) before drawing conclusions.
3. **Do not reproduce request content.** Decision logs can contain query strings, body samples and
   headers. Summarise (counts, detector names, paths, status) — do not paste bodies, tokens,
   cookies, emails or full query strings into the summary. Paths are fine.
4. Do not create log views, sinks, metrics, or IAM bindings. If access is missing, tell the user
   which role is needed (`roles/logging.viewer`) and stop.

## Workflow

### 1. Resolve inputs

Ask only for what is missing: `env/app`, GCP project (default `gcloud config get-value project` —
confirm it), and time window (default `1d`; examples `6h`, `7d`).

### 2. Pull

```bash
scripts/insights.sh --project PROJECT --window 1d ENV/APP
```

`--dry-run` shows what would run. Options: `--limit N` (default 20000 decision rows),
`--shards N`, `--service NAME`, `--out-dir DIR` (default `./kysira-insights/<env>-<app>`),
`--skip-events`. If the ext-proc service isn't found the script lists the Argus services that
exist in the project; ask the user which is right.

It prints `REPORT_*` paths:

| Variable | File | What it holds |
|---|---|---|
| `REPORT_DECISIONS` | `<project>-<date>-<n>.md` | main summary of decisions |
| `REPORT_SIGNAL` | `…-signal-<n>.md` | independent attack-signature cross-check |
| `REPORT_LATENCY` | `…-latency.txt` | latency percentiles, concurrency, events, live config |
| `REPORT_EVENTS_JSON` / `REPORT_DECISIONS_JSON` | raw entries | for re-analysis; contain request text — do not share |

### 3. Read the reports and write the summary

Read the files, then produce a concise markdown summary with these sections. The right-hand
column says where each fact comes from; leave a section out (and say why) if its source is empty.

| Section | Source |
|---|---|
| **Window & coverage** — project, service, window, decisions analysed, truncation | decisions report header table |
| **Mode** — shadow or active | `mode` in the report / "live ext-proc config" in the latency file |
| **Blocked vs allowed** — decisions, flagged, killed; in shadow mode "would have been killed" and the share that is high-confidence vs low-confidence | "Enforcement impact", "By action", "Aggregates" |
| **Top attack signals** — detectors by volume, and the confirmed true positives with their signature class | "Top detectors", "Malicious traffic signal", signal report "Confirmed true positives" |
| **Possible misses / false-positive risk** — requests carrying attack syntax that were not flagged; flagged requests with no corroborating signature | signal report "Possible missed attacks", "Suspect false positives"; decisions report "False-positive risk" |
| **Notable paths** — most-targeted paths (paths only) | "Malicious traffic signal" top paths |
| **Latency** — percentiles as stated; whether queueing is visible; degraded (regex-only) share if reported | latency file; decisions report |
| **Reliability** — inference errors (fail-open), circuit-breaker opens, shadow queue drops | latency file "events" block |
| **Readiness / next steps** — only conclusions the numbers support (e.g. "N would-be kills below the confidence bar — review those before enabling active mode") | derived from the above |

End with the file paths so the user can open the full reports. Keep it to what fits on a screen;
offer to dig into any section.

## What the numbers mean (so you do not misstate them)

- In **shadow mode** nothing is blocked. "Killed" counts what *would* have been blocked.
- "Malicious" in the decisions report means a kill at/above the model-confidence bar or a
  deterministic regex/signature hit. High model confidence is not proof of an attack — the signal
  report's independent signature check is the corroboration.
- Latency in decision logs is ext-proc's wait on the inference call. In async shadow mode the
  client-facing latency is far lower than this; the latency file's request-log lines give the
  client-facing figure when present.
- `degraded` means a regex-only verdict (ML heads skipped for capacity/budget) — reduced model
  coverage, not an outage.

See [GCP reference](references/gcp.md) for log fields, filters and the manual `gcloud` queries
behind each report. Cloud support: [AWS](references/aws.md) is a stub.
