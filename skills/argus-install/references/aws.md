# Argus on AWS — reference

What `argus-install --cloud aws` does on AWS, and why. The public walkthrough it follows is the
[AWS ECS deployment guide](https://docs.kysira.ai/deployment-aws/); this page is the condensed
version the install skill follows.

## Why it differs from GCP

GCP attaches Argus to the load balancer as a **Service Extension** (Envoy `ext_proc`, called by the
LB). An AWS **Application Load Balancer has no equivalent** — it cannot call an external
processor — so the GCP steps do not port. Argus on AWS puts an Envoy that *does* speak `ext_proc`
(the same integration as the Kubernetes guide's "standalone Envoy" model) in front of the app, as a
small ECS service, and points the ALB at it.

## Topology (the only supported one)

```
client → your ALB ──▶ kysira-gateway (ECS/Fargate, N tasks)  ──▶ your app (unchanged)
          listener     task = envoy ─(ext_proc gRPC, localhost)→ kysira-ext-proc ─(HTTP)→ kysira-inference
          rule
```

Supported: an **ECS service** behind an **Application Load Balancer** listener rule (or default
action), in a VPC the gateway can share. Not supported (the script stops and says so): EKS (use the
Kubernetes guide), EC2/Lambda-only targets, NLB, API Gateway, CloudFront, weighted/canary rules.

## What the install creates

| Resource | Name (env `default` / env `prod`) | Notes |
|---|---|---|
| CloudWatch log group | `/ecs/kysira-gateway` / `/ecs/kysira-gateway-prod` | 30-day retention; streams `envoy/…`, `ext-proc/…`, `inference/…` |
| IAM role | `kysira-gateway-exec[-env]` | ECS task execution role (`AmazonECSTaskExecutionRolePolicy`); skip with `--execution-role-arn` |
| Security group | `kysira-gateway[-env]` | inbound 8080 only from the ALB's security group(s) |
| (rule on *your* upstream SG) | gateway SG → app port | the only change to a resource you own besides the cutover |
| Target group | `kysira-gw[-env]` | HTTP 8080, `ip`, health check `/_kysira/upstream-health` (through Envoy to your app, 200–399) |
| Listener rule (attach) | priority = highest in use + 1 | header condition `X-Kysira-Attach: never` forwarding to `kysira-gw`; never matches real traffic. ECS refuses a service whose target group has no load balancer. Deleted by rollback before the target group |
| Task definition | `kysira-gateway[-env]` | 4 vCPU / 8 GiB: inference 2 vCPU/4 GiB, ext-proc, envoy; `KYSIRA_MODE=shadow` |
| ECS service | `kysira-gateway[-env]` | Fargate, default 2 tasks, circuit-breaker rollback, 180 s health-check grace |
| **Cutover** | the listener rule | repointed from your target group to `kysira-gw`; original actions saved to `<out-dir>/original-actions.json` |

Everything is created with the `aws` CLI, one idempotent step at a time: existing pieces are shown
as `SKIP — already exists`, so re-running is safe. The task definition carries a spec hash tag so an
unchanged spec is not re-registered.

## Preflight checks (read-only)

- **Identity**: `sts get-caller-identity` → account + principal; region from `--region`,
  `AWS_REGION`/`AWS_DEFAULT_REGION` or `aws configure`. Confirm both with the user.
- **Discovery**: the ECS service (searched across clusters; `--cluster` if ambiguous), its subnets and
  security groups, its target group → ALB → the **one** listener rule/default action that forwards to
  it (`--listener-port` / `--rule-priority` to disambiguate; weighted rules are refused).
- **Upstream**: how Envoy reaches the app — Cloud Map name or Service Connect alias from the service,
  else `--upstream HOST:PORT` (required). Service Connect also makes the gateway join the namespace.
- **Network egress** (the AWS analogue of GCP's Private Google Access): each gateway subnet's
  `0.0.0.0/0` route decides `assignPublicIp`; no route at all is a WARN listing the VPC endpoints
  Fargate needs (`ecr.api`, `ecr.dkr`, `s3`, `logs`); a mix of public and private subnets is an ERROR.
- **Image access** (see below).
- **Org guardrails** (the analogue of GCP's org-policy checks): `organizations` service control
  policies are read through account → OUs → root when the caller may (usually only the management
  account): a Deny with `aws:RequestedRegion` that excludes the region, or an unconditional Deny of
  `ecs`/`elasticloadbalancing`/`iam`/`ec2`/`logs`, is an **ERROR** naming the policy. If SCPs are not
  readable that is a WARN, not a pass — an SCP can still block `apply`. `iam:SimulatePrincipalPolicy`
  checks the fifteen actions the apply uses; denials are WARN (resource-scoped policies cause false
  denials).
- **Existing Kysira resources** (drives idempotency).

## Image access — what exists

Verified against the Admin Console code and release workflow:

- Admin Console → Argus → Image Access → Add access offers **Google Cloud Run** (project number) and
  **Kubernetes / Docker / other** (JSON pull key, shown once). There is **no AWS-account option**.
- Release images are published to Artifact Registry only (`us-central1-docker.pkg.dev/<registry project>/kysira-agent-releases/<image>`).
  Tags are plain versions (`0.8.0`, no `v`), no `latest`. Multi-arch amd64+arm64; amd64 is the tested one.
- Kysira's own ECR repositories carry no customer pull policy and CI no longer pushes to them. A
  Kysira-owned `…dkr.ecr…` URL from another account is **not pullable** by a client.

**ECR pull-through cache cannot front Artifact Registry** (verified against the ECR user guide and the
`CreatePullThroughCacheRule` API: upstreams are ECR, ECR Public, k8s, Quay, Docker Hub, GHCR, ACR,
GitLab.com, Chainguard — no Google registry). Do not suggest it.

Two image-source modes, both from `docs/deployment-aws.md` → Prerequisite — image access. Ask the user
which they want:

- **(b) Own-ECR mirror (tested; default recommendation).** The user creates the Admin Console pull key,
  mirrors `kysira-inference` and `kysira-ext-proc` into their ECR (docker, or skopeo/crane), and gives you
  the own-account ECR URIs. No secret; the execution role needs only `AmazonECSTaskExecutionRolePolicy`.
- **(a) Direct from Artifact Registry (not verified end to end).** The user saves the key to a file,
  creates a Secrets Manager secret `{"username":"_json_key","password":"<JSON key>"}` from it (the doc's
  `jq --rawfile` one-liner) and gives you the **secret ARN** plus the Artifact Registry URLs
  (`--registry-secret-arn`). Needs NAT/public-IP egress to `us-central1-docker.pkg.dev`.

Ask for a **file path (for the user's own commands) or a secret ARN — never the key**. `--registry-secret-arn`
rejects anything that is not an ARN without echoing it. The user does the key handling; you never read
or print the key.

| Image URL | What preflight does |
|---|---|
| Own-account ECR (`<caller acct>.dkr.ecr.<region>.amazonaws.com/…`) | probes `ecr:BatchGetImage`; if it fails: ERROR "not mirrored yet / tag missing" |
| Another account's ECR | probes the same; `AccessDeniedException` → ERROR explaining there is no AWS registration and to use the pull key + mirror |
| Non-ECR (Artifact Registry) | needs `--registry-secret-arn` (only `DescribeSecret` is called; the value is never read). Reported as "direct pull"; ERROR if the subnets have no internet route. **Not verified end to end**; prefer mirroring. Without the secret: ERROR listing both modes |

If the Admin Console later gains an AWS option, update this page and the script's preflight together.

Envoy is `envoyproxy/envoy` from Docker Hub by default (`--envoy-image` to change; mirror it to ECR if
you hit anonymous-pull limits).

## Gotchas the preflight/plan encode

- **The gateway is in the request path from day one.** Shadow mode never *blocks* and scores off the
  request path, but the request still crosses Envoy, and an unhealthy gateway means no healthy target
  for that rule. Hence ≥2 tasks, the health gate before cutover, and one-command rollback.
- **The health check goes through Envoy to your app.** A healthy target proves Envoy is up *and* can
  reach the upstream with the gateway SG allowed in. `apply` waits for a healthy target (6 min) and
  refuses to cut over otherwise.
- **Request bodies over `--max-request-mb` (default 10) get `413`** — ext_proc `BUFFERED` mode makes
  Envoy hold the whole body. Say this in the plan.
- **Licensed models are refused.** `kysira-inference` reads the licence certificate/key from files;
  ECS cannot mount Secrets Manager as files and no inline form is documented.
- **Model load takes ~a minute** after a task starts (hence the 180 s grace period and the inference
  `startPeriod`); smoke inference errors right after deploy are usually that.
- **Shadow mode + `KYSIRA_SHADOW_ASYNC=true`** answers Envoy before scoring, so shadow latency does
  not rehearse active-mode latency.

## Going active

Not done by the install. After 1–2 weeks of shadow data (use `argus-insights --cloud aws`) and only
with the user's explicit decision: register a task-definition revision with
`KYSIRA_MODE=active,INFERENCE_TIMEOUT_MS=300` on `ext-proc` (keep `KYSIRA_EXTENSION_TIMEOUT_MS=500`,
which is below Envoy's 0.5 s `message_timeout`) and `update-service` to it. Mode is fixed at startup.
Fastest way back to shadow: update the service to the previous revision. See the public guide's
"Graduating to live enforcement".

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Preflight: cannot read the ECR image | own account: not mirrored yet or wrong tag; another account's ECR: there is no AWS registration — use the Admin Console pull key and mirror |
| Tasks stuck `PROVISIONING` / `CannotPullContainerError` | pull access / `repositoryCredentials` missing, or no NAT and no VPC endpoints |
| Targets `unhealthy` | upstream SG does not allow the gateway SG on the app port; `--upstream` wrong; health path not 200–399 (`--app-health-path`) |
| Smoke: no `decision` lines | Envoy cannot reach ext-proc (see the `envoy` stream), or the rule still points at the old target group |
| Smoke: `inference error` / circuit | `connection`/`dial`: inference not up or crashed. `context deadline exceeded`: cold model load or a burst — re-run `smoke` after a minute |
| `apply` denied on an action | missing permission or an SCP — report the exact action; do not work around it |

## Rollback

`argus-install.sh rollback --cloud aws …` **prints** the commands. Order matters: first restore the
saved original actions on the listener rule (that alone restores your traffic path in seconds), then
delete the service, target group, security-group rule and group, and task-definition revisions. The log
group and the IAM role are left in place on purpose.
