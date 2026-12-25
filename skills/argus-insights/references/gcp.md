# Argus insights on GCP — reference

## What gets read

`kysira-ext-proc` writes one single-line JSON log per request to stdout; Cloud Run forwards it to
Cloud Logging. `insights.sh` reads, with the caller's own credentials (`--self` mode of the
bundled scripts — no service-account impersonation, no scoped view):

| Read | Filter | Used for |
|---|---|---|
| Decisions | `resource.type="cloud_run_revision" AND resource.labels.service_name="<ext-proc>" AND jsonPayload.detector:*` | the main report, signal cross-check, latency |
| Events | `jsonPayload.message:*` and not a decision | `inference error`, `inference circuit …`, shadow queue drops |
| Request log | `logName:"run.googleapis.com%2Frequests"` | request rate and client-facing latency |
| Config | `jsonPayload.message="config"` | mode, timeouts, workers as booted |

Needs `roles/logging.viewer` on the project.

## Decision log fields (those the reports use)

`score`, `flagged`, `killed`, `action`, `mode`, `detector`, `reason`, `method`, `path`, `query`,
`latency_ms`, `sidecar_queue_ms`, `sidecar_score_ms`, `tokens`, `degraded`, `degraded_reason`,
`body_sample` (flagged requests only, ≤512 bytes). Header values of sensitive names are already
redacted by ext-proc. Full schema: <https://docs.kysira.ai/observability/>.

## Scripts (in `scripts/`)

| Script | Role |
|---|---|
| `insights.sh` | the entry point: preflight + the four steps below |
| `pull-client-logs.sh` | pulls decision entries, writes the markdown summary + raw JSON |
| `classify-attack-signal.sh` | tests each request against curated attack-syntax regexes; cross-tabs against ext-proc's verdict |
| `pull-client-events.sh` | events, request log and config lines |
| `latency_from_logs.py` | percentiles, concurrency vs latency, event and config summary |

Each also runs standalone; `pull-client-logs.sh --help` lists every tuning option (`--days N`
estimates volume and asks before pulling; `--shards` parallelises large pulls).

## Manual spot checks

```bash
# decisions in the last hour, by action
gcloud logging read 'resource.type=cloud_run_revision AND resource.labels.service_name=kysira-ext-proc AND jsonPayload.message="decision"' \
  --project PROJECT --freshness 1h --format 'value(jsonPayload.action)' | sort | uniq -c

# live mode
gcloud logging read 'resource.type=cloud_run_revision AND resource.labels.service_name=kysira-ext-proc AND jsonPayload.message="config"' \
  --project PROJECT --limit 1 --format 'value(resource.labels.revision_name, jsonPayload.mode)'
```

## Troubleshooting

| Symptom | Cause |
|---|---|
| "service not found" | wrong env → name mapping; pass `--service`, or the project differs |
| Zero decisions | service idle, wrong project, window too short, or the extension is not attached/propagated |
| Permission denied | the account lacks `roles/logging.viewer` |
| "truncated" in the report | raise `--limit`; add `--shards 8` for very large windows |
