# Argus insights on Azure — reference

*Status: experimental.* The queries were syntax-checked offline with a Kusto parser and the pipeline was
tested against a mock `az`; the log tables and columns a real environment produces are unconfirmed.

## What gets read

The Argus gateway's `kysira-ext-proc` container writes one single-line JSON log per request to stdout; the
Container Apps environment ships it to Log Analytics (`ContainerAppConsoleLogs_CL` with a Log Analytics
destination — columns `ContainerAppName_s`, `ContainerName_s`, `Log_s`, `RevisionName_s`, `ContainerGroupName_g`
per [Microsoft Learn](https://learn.microsoft.com/en-us/azure/container-apps/log-monitoring); or the
resource-specific `ContainerAppConsoleLogs` with unsuffixed columns). `insights.sh --cloud azure` reads, with the
caller's own `az login` session and `az monitor log-analytics query` only:

| Read | Filter (KQL) | Used for |
|---|---|---|
| Decisions | `tostring(p.message) == 'decision'` | decision summary, signal cross-check, latency |
| Events | `message` present and not `decision` | `inference error`, `inference circuit …`, shadow queue drops |
| Config | `tostring(p.message) == 'config'` (30 days) | mode, timeouts, workers as booted |

where `p = parse_json(Line)` and `Line` is `coalesce(Log_s, Log)` — the query unions both table names with
`isfuzzy=true` so whichever exists is used. Needs: the `log-analytics` CLI extension (`az extension add -n
log-analytics`; it provides the query command and is **not** in the core CLI), read access to the gateway
Container App and its environment (to find the workspace id), and Log Analytics read access on the workspace.
Nothing else is called besides `az account show`.

Entries are normalised to the shape the GCP pull writes (`{timestamp, insertId, jsonPayload, labels}`), so
`classify-attack-signal.sh` and `latency_from_logs.py` run **unchanged**.

## Decision log fields

Same as GCP — see [the GCP reference](gcp.md#decision-log-fields-those-the-reports-use).

## Differences from GCP and AWS

| | GCP | AWS | Azure |
|---|---|---|---|
| Source | Cloud Logging | CloudWatch Logs | Log Analytics (KQL) |
| Truncated read | newest first | oldest first | **oldest first** |
| Decision summary | full report | short report | short report (same as AWS) |
| Request log / client latency | yes | none | none |
| Ingestion delay | seconds | seconds | **several minutes** (Learn) |

## Scripts (in `scripts/`)

| Script | Role |
|---|---|
| `insights.sh --cloud azure` → `insights-azure.sh` | entry point: sign-in, extension and gateway-app checks, finds the workspace, then the steps below |
| `pull-azure-logs.sh` | runs the KQL, writes the normalised decision/event JSON and the short summary |
| `classify-attack-signal.sh`, `latency_from_logs.py` | shared with GCP and AWS |

## Manual spot check

```bash
az monitor log-analytics query -w WORKSPACE_ID -o table --analytics-query "ContainerAppConsoleLogs_CL | where TimeGenerated > ago(1h) | where ContainerAppName_s == 'kysira-gateway' and ContainerName_s == 'ext-proc' | take 20"
```

## Troubleshooting

| Symptom | Cause |
|---|---|
| "extension is not installed" | `az extension add -n log-analytics` (you run it) |
| "gateway Container App … not found" | wrong `--resource-group` / env → name mapping; the error lists the gateway apps that exist |
| "environment does not log to Log Analytics" | the environment ships logs elsewhere; pass `--workspace-id` if you ingest them in a workspace anyway |
| Zero decisions | gateway idle, the entry still points at the app, window too short, or ingestion lag |
| Authorization error | the account lacks read access on the workspace (typically *Log Analytics Reader*) |
| `Truncated | YES` | raise `--limit` or shorten `--window` (the read covers the start of the window) |
