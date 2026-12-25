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

## Sizing and tuning after smoke

The install defaults are a conservative starting point: inference 2 vCPU/4 GiB, Cloud Run
concurrency 12, min 1 instance; ext-proc's async-shadow timeout is 500 ms. If `argus-insights` or
the decision logs show a high `degraded` share (regex-only verdicts), tune before drawing
conclusions from coverage. In one production deployment, these settings took degraded from ~88%
to ~1.4% with no impact on API latency or errors:

```bash
# inference: match Cloud Run concurrency to the model slots and keep CPU allocated
gcloud run services update kysira-inference[-env] \
  --region REGION --project PROJECT \
  --concurrency 4 --min-instances 4 --max-instances 24 --no-cpu-throttling

# ext-proc: allow background scoring to finish inside its async-shadow budget
gcloud run services update kysira-ext-proc[-env] \
  --region REGION --project PROJECT \
  --update-env-vars INFERENCE_TIMEOUT_MS=1500
```

Treat these as a reference point, not universal defaults: capacity and cost depend on traffic,
and `--min-instances 4` is four always-on inference instances. Confirm sizing changes with the
user. `INFERENCE_TIMEOUT_MS=1500` is for async shadow (the LB is not waiting); before active mode,
use the inline timeout ordering under [Going active](#going-active).

## Licensing and rotating the bundle

When licensing is used, `argus-install` stores the license token, agent certificate chain and
private key in Secret Manager as `kysira-license-{token,cert,key}`, mounted with `:latest`.

- **Rotating:** re-run `plan`/`apply` with the new `--license-token-file`, `--license-cert-file`
  and `--license-key-file` paths (the plan adds new secret versions and new Cloud Run revisions),
  or add the three new secret versions yourself and roll a new inference revision. Keep the old
  revision for rollback until the new one is healthy.
- **Key-grant mTLS warning at startup:** if the log shows `key-grant stage failed` or the
  certificate/license pair is otherwise stale, an unencrypted model still boots (the failure is
  logged and soaked) — but rotate to the current Admin Console bundle before relying on the
  license gate or an encrypted image. Under `LICENSE_ENFORCEMENT=enforce` a denied or expired
  license fails closed, and with `LICENSE_MODEL_ENCRYPTED=true` a key-grant failure **fails
  closed at boot**. Rotate while still in shadow/fail-open.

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
| Smoke: `inference error` / circuit events | `connection`/`dial` errors: Private Google Access off, inference not ready, VPC network/subnet wrong. `context deadline exceeded`: inference is reachable but slower than `INFERENCE_TIMEOUT_MS` (500 ms in shadow) — cold start or a burst on 2 vCPUs; those requests fail open, unscored. Re-run `smoke` after a minute; if it persists, raise `INFERENCE_TIMEOUT_MS` (e.g. 1500 in async shadow), `--min-instances` or CPU, and add `--no-cpu-throttling` |
| Startup logs `key-grant stage failed` / mTLS warning | stale or mismatched license bundle (token/cert/key), or the certificate does not match the license tenant. An unencrypted model still boots while the failure is logged/soaked; rotate to the current Admin Console bundle before `LICENSE_ENFORCEMENT=enforce` (bad license fails closed) or an encrypted image (`LICENSE_MODEL_ENCRYPTED=true`, key-grant failure fails closed at boot) — see [Licensing and rotating the bundle](#licensing-and-rotating-the-bundle) |
| Every callout `401`/`403` in ext-proc request logs, no `decision` lines | Cloud Run still enforces the invoker check (org policy blocked `allUsers`, or the flag was missing). Re-deploy ext-proc with `--no-invoker-iam-check --ingress internal-and-cloud-load-balancing` |
| Extension import fails | `networkservices` API off, forwarding rule not `EXTERNAL_MANAGED`, or regional/global mismatch |

## Rollback

`argus-install.sh rollback …` prints the commands. Order matters: delete the traffic extension
first (that alone restores the original path), then backend service, NEG, and the two Cloud Run
services. APIs, Private Google Access, and secrets are left alone.
