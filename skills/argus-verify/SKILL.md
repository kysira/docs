---
name: argus-verify
description: Verify that a Kysira Argus install is really scoring traffic, however it was installed - by hand from the documentation, with Terraform or Helm, or with the argus-install skill. Sends one benign and one attack-shaped request to the user's own URL, finds Argus's own record of exactly those requests, and checks mode, routing, health, versions and unscored traffic. Read-only. Use when the user asks whether Argus is installed correctly, working, protecting their app, or wants to check, test or validate an existing install.
compatibility: Needs bash, curl and jq, plus one of - the AWS CLI v2 (AWS), gcloud (GCP), or network access to Argus's Prometheus /metrics endpoint (EC2, Kubernetes, anything else). Uses the user's own cloud session.
metadata:
  product: argus
  cloud: aws, gcp, any (metrics endpoint)
---

# Verify an Argus install (read-only)

A `200` from the site proves nothing: Argus **fails open**, so an install that inspects no traffic looks
exactly like one that works. This skill looks for Argus's own record of two requests it has just sent.

It does not need to know how Argus was installed, and does not expect the resource names in the docs.

## Hard rules

1. **Say "verified" only if the script prints `verify: VERIFIED`.** `INCONCLUSIVE` (exit 3) means nothing failed
   but nothing was proved. Report it that way.
2. **Get the user's OK before running it.** It sends two GET requests to their URL, one of them shaped like
   SQL injection (`q=1' OR '1'='1`). That can trigger alerts in another WAF or their SIEM. Suggest a page that
   is safe to GET. Only use a URL the user says is theirs.
3. **Change nothing.** If a check fails, explain the cause and the fix. Do not edit cloud resources from this
   skill, even if asked to "just fix it"; agree on the change first, outside this skill.
4. Never ask for keys or tokens. Do not paste log lines into the chat; they can contain request data.

## 1. Pick where Argus's record is read from

Ask how traffic reaches the app, if it is not clear.

| Install | Command |
|---|---|
| **AWS ECS** gateway ([guide](https://docs.kysira.ai/deployment-aws/)) | `--cloud aws --region R` (finds the gateway by its containers) |
| **AWS EC2 + Envoy** ([guide](https://docs.kysira.ai/deployment-aws-ec2-envoy/)) | run on the **web host**: `--metrics-url http://SCORING_HOST:9090/metrics` |
| **AWS EC2 + nginx** ([guide](https://docs.kysira.ai/deployment-aws-ec2/)) | the same, plus `--integration nginx` |
| EC2 with Argus's logs in CloudWatch | `--cloud aws --region R --log-group GROUP` (plus `--integration nginx` for the nginx adapter) |
| **GCP** Cloud Run | `--cloud gcp --project P` (`--service NAME` if it is not `kysira-ext-proc`) |
| **Kubernetes** (EKS, GKE, AKS, …) | `kubectl port-forward` to port 9090 of ext-proc or the adapter, then `--metrics-url http://127.0.0.1:9090/metrics` |
| Azure | use `argus-install`'s `smoke --cloud azure` |

Prefer logs to metrics when both are possible: a log line names our request, a counter can also move because of
someone else's.

## 2. Run it

```bash
scripts/verify.sh --url https://api.example.com/ --cloud aws --region us-east-1 --expect shadow
```

- `--expect shadow|active`: what the user believes the mode is. Ask; a mismatch is a finding.
- `--header 'X-Kysira-Preview: envoy'` (or `nginx`): test through the preview rule **before** the cutover.
- Use the `https://` URL if the site redirects.
- It waits up to 2 minutes for logs. `VERIFY_WAIT=300` waits longer.

## 3. Report

Lead with the last line (`VERIFIED`, `FAILED` or `INCONCLUSIVE`), then the mode, then every `FAIL` and `WARN` with
its fix. The [reference](references/checks.md) lists each check, what it means and what to do.

If it is verified, offer the next step: `argus-monitor` for a dashboard and alarms, `argus-insights` for what
Argus has seen. In **shadow** mode remind them that nothing is blocked yet.
