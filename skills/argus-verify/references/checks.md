# Argus verify — checks and fixes

`PASS` is good, `FAIL` means Argus is not doing its job, `WARN` is worth fixing, `SKIP` could not be checked.

| Exit code | Last line | Meaning |
|---|---|---|
| 0 | `VERIFIED` | Argus's own record shows it scored **and flagged** this run's attack request, and nothing failed |
| 1 | `FAILED` | at least one check failed |
| 2 | — | wrong options, or several gateways found (it lists them) |
| 3 | `INCONCLUSIVE` | nothing failed, but there is no proof of scoring |

## Is Argus scoring? (every install)

| Check that failed | What to do |
|---|---|
| benign request reaches the app | Wrong URL, app down, or `http` redirecting to `https` before Argus sees it |
| **Argus scored and flagged the attack request** — no record | The one that matters. Either traffic does not go through the proxy (cutover not done, a CDN or another load balancer in front, wrong hostname), or the proxy cannot reach ext-proc / the adapter and fails open: check the security group (50051 for ext-proc, 8090 for the nginx adapter) and the proxy's own log |
| Argus scored … — scored, but not flagged | `KYSIRA_SCORE_THRESHOLD` is above 0.95, or inference is not healthy |
| Argus counters moved with the requests | Same causes as "no record". With several replicas you may be reading another one's counters: repeat, or use logs |
| mode is … | `KYSIRA_MODE` is read once, at start. Change it and redeploy. A variable named `MODE` is ignored |
| active mode blocks the attack request | Argus flagged it but the client did not get `403`: look at the proxy's configuration |
| the attack request was not blocked | In shadow mode a `403` comes from something else, usually another WAF in front. Argus never sees what that WAF stops |
| nothing passed unscored in the last 15m | `inference error`: inference is down, starting, or slower than `INFERENCE_TIMEOUT_MS`. `circuit open`: it failed repeatedly. `queue full` / `overloaded`: it needs more capacity. All of these pass traffic **unscored** |
| full model coverage (WARN) | Too little capacity: some requests got the signature check only |

## AWS ECS gateway only

| Check | What to do |
|---|---|
| gateway tasks are running | Service events: image pull, health check, no egress |
| gateway targets are healthy | The health check goes through Envoy to your app: check that the app's security group allows the gateway, and the health path |
| load balancer sends traffic to the gateway | The [cutover](https://docs.kysira.ai/deployment-aws/#4-verify-then-cut-over) was not done: no rule for real traffic forwards to the gateway |
| image versions (WARN) | Deploy the same release of `kysira-ext-proc` and `kysira-inference`, pinned |
| Envoy fails open (WARN) | Without `failure_mode_allow: true`, losing ext-proc rejects your traffic |
| request bodies reach Argus (WARN) | `request_body_mode` must be `BUFFERED`, or JSON and form bodies are not scored |

## What it does not check

- **Request bodies**, end to end: the test uses GET, because a POST could change data in your app. nginx
  `auth_request` installs never score bodies.
- Detection quality, load, or failover. One flagged request shows the path works, not that every attack is caught.
- With `--metrics-url`, routing and Envoy settings.

## Permissions

AWS: `ecs:List*`, `ecs:Describe*`, `elasticloadbalancing:Describe*`, `logs:FilterLogEvents`,
`sts:GetCallerIdentity`. GCP: `roles/logging.viewer`.
