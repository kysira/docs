# Argus in CloudWatch — reference

`assets/argus-cloudwatch.yaml` is a plain CloudFormation template. It reads Argus's existing log group and changes
nothing else. The [skill](https://docs.kysira.ai/skills/argus-monitor/) finds the parameters for you; to install it
by hand:

```bash
curl -fsSLO https://docs.kysira.ai/skills/argus-monitor/assets/argus-cloudwatch.yaml
aws cloudformation deploy --stack-name kysira-argus-prod-cloudwatch --template-file argus-cloudwatch.yaml \
  --parameter-overrides EnvName=prod LogGroupName=/ecs/kysira-gateway AlarmTopicArn=SNS_TOPIC_ARN
```

## What you see

| Panel | Question it answers |
|---|---|
| Requests scored | Is Argus seeing my traffic? |
| Would block / Blocked | What is it catching? (shadow mode / active mode) |
| **Unscored-traffic events** | Is anything passing without inspection? Should be 0 |
| Scoring latency p50/p95/p99 | Is inference fast enough? This is ext-proc's wait on inference. In shadow mode your users do not wait for it |
| Coverage problems | Unscored events, and decisions made by signatures only because inference was busy |
| Gateway CPU and memory | Do I need more tasks? (needs `EcsCluster`, `EcsService`) |
| Response time through the gateway, healthy targets | What do users experience? Your app's own time is included (needs `LoadBalancer`, `TargetGroup`) |
| Top detectors, most-flagged paths, latest problems | What should I look at first? |

## Alarms

| Alarm | Fires when | Why |
|---|---|---|
| `…-unscored-traffic` | 5 or more events in 5 minutes, twice in a row | Argus is failing open |
| `…-no-decisions` | nothing scored for 30 minutes | Traffic bypasses Argus, which causes no error anywhere. Turn it off (`NoDecisionPeriods=0`) or lengthen it for quiet sites |
| `…-slow-scoring` | p95 above 400 ms for 15 minutes | Close to the 500 ms timeout, after which requests pass unscored |

Metrics count only log lines written **after** the stack exists. The tables read the log directly and also cover the past.

## nginx adapter

`LogFormat=text` reads the `kysira-nginx-auth-adapter` lines. They have no `degraded` field, and their latency carries
a unit CloudWatch cannot parse, so the latency and coverage panels and the slow-scoring alarm are left out. nginx also
sends the load balancer's health checks through Argus, so "Requests scored" includes them.

## Argus on EC2

The EC2 guides log to journald. To send Argus's log to CloudWatch, create the log group, allow the scoring instance's
role `logs:CreateLogStream` and `logs:PutLogEvents` on it, and recreate the scoring container with its other flags
unchanged but these in place of the two `--log-…` flags:

```bash
aws logs create-log-group --log-group-name /ec2/kysira-argus
aws logs put-retention-policy --log-group-name /ec2/kysira-argus --retention-in-days 30

  --log-driver awslogs --log-opt awslogs-region=REGION --log-opt awslogs-group=/ec2/kysira-argus \
  --log-opt awslogs-stream=kysira-ext-proc      # or kysira-adapter
```

`journalctl -t …` then no longer shows that container; `docker logs` still does. Recreating it takes a second or two,
during which requests pass unscored. This has not been tested on EC2. Then install with
`LogGroupName=/ec2/kysira-argus` (and `LogFormat=text` for the nginx adapter).

## Cost

AWS bills for custom metrics (up to 6), alarms (up to 3), the dashboard, and the log data scanned each time the three
tables load. On a busy log group, shorten the dashboard's time range.
