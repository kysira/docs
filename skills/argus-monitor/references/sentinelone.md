# Argus in SentinelOne — reference

```
Argus → CloudWatch Logs → subscription filter → Lambda (in your account) → Singularity Data Lake → dashboard
```

You need the **Singularity Data Lake** (AI SIEM). Endpoint protection alone has nowhere to put this data. Installing
the SentinelOne agent on the hosts does not collect Argus decisions either: they are application logs.

Status: the forwarder's code is tested and the dashboard passes SentinelOne's published query and panel checks, but
neither has been run against a live tenant yet.

## What is sent

| Sent | Never sent |
|---|---|
| action, score, detector, mode, method, **URL path**, latency, degraded flag, configuration changes, inference error text | request bodies, headers, cookies, query strings, the matched text (`reason`), client IP |

It is an allow-list (`KEEP` in the template). If your URL paths contain personal data, remove `path` before you install.

## 1. Store the key

In SentinelOne create a **Log Write Key** (Singularity Data Lake → API Keys) **in the account or site where you want
the data**: the key decides where events land, and events sent with another site's key are accepted but not visible to
you. A Management Console API token is not the same thing. Save the key to a file, then:

```bash
aws secretsmanager create-secret --name kysira-sentinelone --secret-string file://s1-key.txt && rm s1-key.txt
```

Use a secret encrypted with the default `aws/secretsmanager` key. With your own KMS key, also allow the forwarder's
role `kms:Decrypt`.

## 2. Install the forwarder

Use the [skill](https://docs.kysira.ai/skills/argus-monitor/), or by hand:

```bash
curl -fsSLO https://docs.kysira.ai/skills/argus-monitor/assets/argus-sentinelone-forwarder.yaml
aws cloudformation deploy --stack-name kysira-argus-prod-sentinelone --template-file argus-sentinelone-forwarder.yaml \
  --capabilities CAPABILITY_IAM --parameter-overrides EnvName=prod LogGroupName=/ecs/kysira-gateway \
  IngestUrl=https://ingest.us1.sentinelone.net TokenSecretArn=SECRET_ARN AlarmTopicArn=SNS_TOPIC_ARN
```

`IngestUrl` depends on your region (`us1`, `eu1`, …). Add `LogFormat=text` for the nginx adapter. Argus on EC2 must
[log to CloudWatch](https://docs.kysira.ai/skills/argus-monitor-cloudwatch/#argus-on-ec2) first.

**Volume:** one small event per request. `ForwardPassed=false` sends only flagged requests and problems; totals and
latency on the dashboard then cover flagged requests only.

## 3. Create the dashboard

Download [argus-sentinelone-dashboard.json](https://docs.kysira.ai/skills/argus-monitor/assets/argus-sentinelone-dashboard.json),
create a new dashboard in SentinelOne, open its JSON editor, paste the file and save. No custom parser is needed:
events arrive as fields.

## 4. Check it

Search SentinelOne for the events, then open the dashboard:

```text
dataSource.name='Kysira Argus' argus_event=*
```

| Field | Values |
|---|---|
| `argus_event` | `decision`, `problem` (traffic passed unscored), `config` (Argus started) |
| `argus_action` | `passed`, `shadow_kill` (would block), `active_kill` (blocked) |
| `argus_detector`, `argus_score`, `argus_method`, `argus_path`, `argus_mode`, `argus_env` | as logged |
| `argus_latency_ms` | scoring time |
| `argus_problem`, `argus_error` | why a request passed unscored |

Always filter on `argus_event`. SentinelOne stores its own ingest-accounting rows under the same `dataSource.name`,
and they inflate a plain count.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `argus-monitor.sh status sentinelone` says FAILING | Read the forwarder's log. `401`/`403`: wrong key type. "rejected the batch": key or scope. Timeout: wrong region in `IngestUrl` |
| Status OK, nothing in SentinelOne | The key belongs to another account or site, or the search looks at another scope |
| NO DATA | Argus is not logging to that group. Run `argus-verify` |
| Stack fails on the subscription filter | The log group already has two, the AWS limit |
| A few duplicates | A batch that failed half-way is retried |
| Gaps after an outage | AWS retries a failed batch twice, then drops it. The events are still in CloudWatch |
