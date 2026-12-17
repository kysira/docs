# Argus on GCP — reference

What `argus-install` does on Google Cloud, and why. The authoritative walkthrough is the public
[GCP Cloud Run deployment guide](https://docs.kysira.ai/deployment-gcp/); this page is the
condensed version the install skill follows.

## Topology

```
client → External Application LB ──(Service Extension, gRPC)──▶ kysira-ext-proc (Cloud Run)
              │                                                     │ HTTP, via your VPC
              ▼                                                     ▼
        your Cloud Run app                                   kysira-inference (Cloud Run)
```

One `kysira-ext-proc` covers every backend behind the forwarding rule.

## What the install creates

| Resource | Name (env `default` / env `prod`) | Notes |
|---|---|---|
| Cloud Run `kysira-inference` | `kysira-inference` / `kysira-inference-prod` | 2 vCPU, 4 GiB, `--ingress internal`, min 1 instance, concurrency 12 |
| Cloud Run `kysira-ext-proc` | `kysira-ext-proc` / `kysira-ext-proc-prod` | HTTP/2, VPC egress `all-traffic`, `KYSIRA_MODE=shadow`, min 1 instance |
| Serverless NEG | `kysira-ext-proc-neg[-env]` | points at ext-proc |
| Backend service | `kysira-ext-proc-bs[-env]` | HTTP2; regional or global to match the LB |
| Traffic extension | `kysira-waf[-env]` | attached to your forwarding rule, `failOpen: true` |
| Secrets (if licensing) | `kysira-license-{token,cert,key}` | Secret Manager, mounted into inference |

Required APIs: `run`, `compute`, `networkservices` (plus `secretmanager` with licensing).

## Regional vs global LB

| | Regional ALB | Global ALB |
|---|---|---|
| Detected from | forwarding rule has a region | forwarding rule is global |
| Extension | `observabilityMode: true`, timeout 2s — the LB never waits on Argus (**Phase 1**) | inline, timeout 0.5s, Argus answers CONTINUE in shadow mode — latency is in the request path from day one |
| Backend service | regional | global, `--port-name=http` |

`failOpen: true` in both: an Argus outage passes traffic through (unscored).

## Gotchas the preflight/plan encode

- **Private Google Access** must be on for the egress subnet. Without it ext-proc cannot reach
  inference, its circuit breaker opens, and — because the extension is fail-open — requests pass
  **unscored** while everything looks healthy. The plan enables it if it is off.
- **The load balancer's callout carries no credentials** (verified against real APIs: with the
  invoker IAM check on, every callout to ext-proc is answered `403`; granting `run.invoker` to
  the project's service agents or compute service account changes nothing; the Service
  Extensions service agent does not even exist). So Cloud Run must not enforce the check.
  - **Default (`--invoker-mode no-iam-check`)**: deploy with `--no-invoker-iam-check` and ext-proc
    `--ingress internal-and-cloud-load-balancing`. No IAM binding is created, so it works under an
    org policy that forbids `allUsers`; direct requests to the `*.run.app` URL get 404 while the
    load balancer's callouts succeed. Needs a recent gcloud and `run.allowedIngress` to allow
    `internal-and-cloud-load-balancing`.
  - **`--invoker-mode allusers`**: the documented `--allow-unauthenticated`. Needs
    `iam.allowedPolicyMemberDomains` to allow `allUsers`; otherwise the deploy merely *warns*
    ("Setting IAM policy failed") and the callout path is broken. Preflight refuses this combination.
  - Not tested/needed: hosting the callout on GCE/GKE (no Cloud Run invoker there) — a possible
    fallback if an org forbids both options; ask Kysira support.
  - Inference is `--ingress internal` + `--no-invoker-iam-check`: only your VPC can reach it.
- **Image access** is granted to your project's Cloud Run service agent by *project number* in the
  Kysira Admin Console. The service agent exists once Cloud Run has been used in the project.
- **Scale-out is slow** (25–50 s per new inference instance). Size `--min-instances` for normal
  peak rather than relying on autoscaling.
- Shadow mode with `KYSIRA_SHADOW_ASYNC=true` (default) answers the LB before scoring, so it does
  *not* rehearse active-mode latency.

## Going active

Not done by the install. After 1–2 weeks of shadow data (use `argus-insights`), and only with the
user's explicit decision: move the extension inline (drop `observabilityMode`, `timeout: 0.5s`),
then set `KYSIRA_MODE=active,INFERENCE_TIMEOUT_MS=300,KYSIRA_EXTENSION_TIMEOUT_MS=500` on ext-proc.
Mode is fixed at startup; flipping it creates a new revision. Fastest rollback is a traffic shift
back to the previous revision (`gcloud run services update-traffic kysira-ext-proc
--to-revisions PREV=100`). Follow the public guide's "Graduating to live enforcement" section.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Deploy: "image not found" / "permission denied" | wrong image URL (placeholders), or project number not registered in the Admin Console, or Cloud Run never used in the project yet |
| Smoke: no `decision` lines | extension still propagating (wait a few minutes); LB traffic not hitting the forwarding rule; wrong rule chosen |
| Smoke: `inference error` / circuit events | `connection`/`dial` errors: Private Google Access off, inference not ready, VPC network/subnet wrong. `context deadline exceeded`: inference is reachable but slower than `INFERENCE_TIMEOUT_MS` (500 ms in shadow) — cold start or a burst on 2 vCPUs; those requests fail open, unscored. Re-run `smoke` after a minute; if it persists, raise `--min-instances`/CPU |
| Every callout `401`/`403` in ext-proc request logs, no `decision` lines | Cloud Run still enforces the invoker check (org policy blocked `allUsers`, or the flag was missing). Re-deploy ext-proc with `--no-invoker-iam-check --ingress internal-and-cloud-load-balancing` |
| Extension import fails | `networkservices` API off, forwarding rule not `EXTERNAL_MANAGED`, or regional/global mismatch |

## Rollback

`argus-install.sh rollback …` prints the commands. Order matters: delete the traffic extension
first (that alone restores the original path), then backend service, NEG, and the two Cloud Run
services. APIs, Private Google Access, and secrets are left alone.
