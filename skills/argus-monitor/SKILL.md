---
name: argus-monitor
description: Set up monitoring for a Kysira Argus install on AWS - an installable CloudWatch dashboard with alarms, and a forwarder plus dashboard for the SentinelOne Singularity Data Lake. Shows traffic scored, attacks flagged or blocked, scoring latency and traffic that passed unscored. Shows a plan and waits for explicit confirmation. Use when the user wants a dashboard, metrics, alerts or logs for Argus, or wants to see how Argus is performing in CloudWatch, SentinelOne or their SIEM.
compatibility: Needs bash, jq and the AWS CLI v2 with the user's own session. The SentinelOne part needs a Singularity Data Lake Log Write Key, which the user stores in AWS Secrets Manager.
metadata:
  product: argus
  cloud: aws
---

# Monitor Argus (AWS: CloudWatch and SentinelOne)

| Target | What it installs |
|---|---|
| `cloudwatch` | Metric filters on Argus's log group, three alarms, a dashboard |
| `sentinelone` | A Lambda that sends Argus decisions to the Singularity Data Lake, an alarm if it fails, and a dashboard file to import |

They are independent. A team that lives in SentinelOne should still take `cloudwatch` for its alarms: it keeps
working when the forwarder does not. For a one-off summary use `argus-insights`. For Grafana, Datadog or GCP see
[Observability](https://docs.kysira.ai/observability/).

**Status:** the templates and dashboards are checked offline (linted, and the forwarder's code is tested), but have
**not yet been run in a live AWS account or SentinelOne tenant**. Tell the user, and suggest a non-production
environment first.

## Hard rules

1. **Show the plan and get an explicit yes before `apply`.** `apply` refuses without the `--plan-id` of that plan.
2. **SentinelOne sends data out of the user's AWS account.** Say so. Read them the plan's NOTE lines: which fields
   leave, that URL paths are among them, and that it is one event per request unless `--flagged-only`.
3. **Never ask for, accept, read or print the SentinelOne key.** The user stores it themselves and gives you the
   secret's **ARN**. If they paste a key, tell them to revoke it.
4. If something is denied, report the exact permission and stop. Do not edit policies.

## Workflow

**1. Find the log group.** ECS installs log to `/ecs/kysira-gateway` (or `-<env>`). If the user installed by hand,
run `argus-verify` first: it prints the real log group, cluster and service. On EC2 the guides log to journald, so
nothing reaches CloudWatch until they [change the log driver](references/cloudwatch.md#argus-on-ec2).

**2. Plan, confirm, apply.**

```bash
scripts/argus-monitor.sh plan  cloudwatch --region R --env prod --log-group G --ecs-cluster C --ecs-service S --alarm-topic SNS_ARN
scripts/argus-monitor.sh apply cloudwatch <same options> --plan-id PLAN_ID

scripts/argus-monitor.sh plan  sentinelone --region R --env prod --log-group G --ingest-url https://ingest.us1.sentinelone.net --token-secret-arn ARN
scripts/argus-monitor.sh apply sentinelone <same options> --plan-id PLAN_ID
```

Ask whether they have an SNS topic: without `--alarm-topic` nobody is notified. For quiet sites set
`--no-decision-periods 0`, or the "no decisions" alarm fires every night.

**3. SentinelOne only: create the dashboard** from `assets/argus-sentinelone-dashboard.json`
([steps](references/sentinelone.md#3-create-the-dashboard)).

**4. Check that data arrives** after a few minutes of traffic: `scripts/argus-monitor.sh status cloudwatch|sentinelone …`.
For SentinelOne, `status` proves only that the collector *accepted* the events. Have the user run the query it prints
in SentinelOne before you call it working.

**Remove:** `scripts/argus-monitor.sh rollback …` prints the one command.

References: [CloudWatch](references/cloudwatch.md), [SentinelOne](references/sentinelone.md).
