# Argus insights on AWS — reference

## What gets read

The Argus gateway's `kysira-ext-proc` container writes one single-line JSON log per request to stdout;
the task's `awslogs` driver ships it to CloudWatch Logs (`/ecs/kysira-gateway[-<env>]`, stream prefix
`ext-proc/`). `insights.sh --cloud aws` reads, with the caller's own credentials and
`aws logs filter-log-events` only:

| Read | Filter pattern | Used for |
|---|---|---|
| Decisions | `{ $.message = "decision" }` | decision summary, signal cross-check, latency |
| Events | `{ ($.message = *) && ($.message != "decision") }` | `inference error`, `inference circuit …`, shadow queue drops |
| Config | `{ $.message = "config" }` (30 days) | mode, timeouts, workers as booted |

Needs `logs:FilterLogEvents` and `logs:DescribeLogGroups` on the log group. Nothing else is called
besides `sts get-caller-identity` (to name the account in the report files).

Entries are normalised to the shape the GCP pull writes (`{timestamp, insertId, jsonPayload, labels}`),
so `classify-attack-signal.sh` and `latency_from_logs.py` run **unchanged**.

## Decision log fields

Same as GCP — see [the GCP reference](gcp.md#decision-log-fields-those-the-reports-use).

## Differences from GCP

| | GCP | AWS |
|---|---|---|
| Source | Cloud Logging, Cloud Run service | CloudWatch Logs, gateway log group |
| Order of a truncated read | newest first | **oldest first** — covers the start of the window |
| Decision summary | full report | short report (enforcement impact, mode/action, detectors, paths); signal and latency reports identical |
| Request log / client-facing latency | `run.googleapis.com/requests` | none — Envoy's access log is not shipped as JSON; no client-facing latency figure |
| Sharding / `--days` estimate | yes | no (`--window`, `--limit`) |

## Scripts (in `scripts/`)

| Script | Role |
|---|---|
| `insights.sh --cloud aws` → `insights-aws.sh` | entry point: preflight (identity, log group exists) + the steps below |
| `pull-aws-logs.sh` | reads CloudWatch, writes the normalised decision/event JSON and the short summary |
| `classify-attack-signal.sh`, `latency_from_logs.py` | shared with GCP |

## Manual spot checks

```bash
aws logs filter-log-events --log-group-name /ecs/kysira-gateway --log-stream-name-prefix ext-proc \
  --start-time $(( ($(date +%s) - 3600) * 1000 )) --filter-pattern '{ $.message = "decision" }' --max-items 20

aws logs filter-log-events --log-group-name /ecs/kysira-gateway --log-stream-name-prefix ext-proc \
  --filter-pattern '{ $.message = "config" }' --max-items 1
```

## Troubleshooting

| Symptom | Cause |
|---|---|
| "log group not found" | wrong env → name mapping or region; pass `--log-group` / `--region`. The error lists the gateway log groups that exist |
| Zero decisions | gateway idle, listener rule not yet pointing at the gateway, window too short, or wrong region |
| `AccessDeniedException` | the principal lacks `logs:FilterLogEvents` on the log group |
| "Truncated | YES" | raise `--limit`, or shorten `--window` (the read covers the start of the window) |
