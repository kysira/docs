---
name: argus-install
description: Install Kysira Argus (the AI request-inspection WAF) next to an app you already run, on Google Cloud (Cloud Run behind an external Application Load Balancer), AWS (ECS/Fargate behind an Application Load Balancer) or (experimental) Azure (Container Apps behind Front Door or Application Gateway). Runs preflight checks, shows a plan and waits for explicit confirmation, deploys Argus in shadow mode (GCP - a Service Extension; AWS and Azure - an Envoy gateway service), smoke-tests it and prints rollback steps. Use when the user wants to install, set up, deploy or add Argus / Kysira to a GCP, AWS or Azure environment.
compatibility: Needs bash, curl, and the user's own cloud CLI session - gcloud for GCP, the AWS CLI v2 plus jq for AWS, the Azure CLI (az login as the user, plus its log-analytics extension) plus jq for Azure.
metadata:
  product: argus
  cloud: gcp, aws, azure (experimental)
---

# Install Argus (GCP, AWS or Azure)

Pick the cloud first (`--cloud gcp` is the default; `--cloud aws` for AWS; `--cloud azure` for Azure,
which is **experimental**) and ask the user if it is not obvious. **GCP** is described below; **AWS** has a different shape (no Service Extensions on
an ALB) and its own section at the end — read it before running anything with `--cloud aws`.

## GCP

Argus attaches to your load balancer as a **Service Extension**. The load balancer calls
`kysira-ext-proc` (gRPC), which scores each request with `kysira-inference`. This skill installs
both services and the extension **in shadow mode**: Argus scores and logs what it *would* block,
and never blocks anything. Turning on blocking is a separate, deliberate step (see
[GCP reference](references/gcp.md#going-active)).

The target is given as `<env/app>`, e.g. `prod/api`:

- **app** — the Cloud Run service that serves your application (must already exist).
- **env** — an environment label. `default` uses the documented resource names
  (`kysira-ext-proc`, …); any other value suffixes them (`kysira-ext-proc-prod`) so several
  environments can live in one project.

## Hard rules

1. **Never change anything before the user has seen the plan and said yes in this conversation.**
   `preflight` and `plan` are read-only. `apply` refuses to run without `--plan-id` from a `plan`
   the user confirmed; if anything changed since, it refuses again.
2. **Use the user's own credentials** (whatever `gcloud` is logged in as). Do not create service
   accounts, keys, or impersonate anyone.
3. **Never put a secret on a command line, in a file you write, or in chat.** License material is
   passed as *file paths* the user owns. Image URLs and license files come from the user (Kysira
   Admin Console) — if missing, ask; do not guess or invent them.
4. **Stay in shadow mode.** Do not set `KYSIRA_MODE=active` as part of an install.
5. **Never continue past a blocked callout path.** The load balancer's callout carries no
   credentials, so Cloud Run must not enforce its invoker check. If it does, every callout gets
   `403`, the (fail-open) extension lets traffic through, and Argus inspects nothing while
   everything looks healthy. Preflight/plan detect this (org policy
   `iam.allowedPolicyMemberDomains` forbidding `allUsers`; `run.allowedIngress` forbidding
   `internal-and-cloud-load-balancing`; a gcloud without `--no-invoker-iam-check`). When they
   report an `ERROR` about it, **stop and tell the user the exact workaround from the message** —
   do not retry with other flags, do not edit org policies yourself, do not apply anyway.
6. Do not edit the user's load balancer, URL map, or app service. The only thing attached to their
   forwarding rule is the Kysira traffic extension.

## Workflow

All commands are run through `scripts/argus-install.sh` (path is relative to this skill's folder).
Every command takes the same options, so pass the same ones each time.

### 1. Gather inputs

Ask for anything missing. You need:

| Input | Where it comes from |
|---|---|
| `env/app` | the user (the slash command passes it) |
| GCP project | `--project`, `KYSIRA_GCP_PROJECT`, or `gcloud config get-value project` — **confirm it with the user**, since it decides where things get created |
| Inference + ext-proc image URLs | Kysira Admin Console → Argus → Image Access (`--inference-image`, `--extproc-image`, or `KYSIRA_INFERENCE_IMAGE` / `KYSIRA_EXTPROC_IMAGE`) |
| Image access | The user's **project number** must be registered in the Admin Console (Image Access → Google Cloud Run) — preflight prints the number to paste |
| Callout access mode | Default `--invoker-mode no-iam-check` (works even when the org forbids `allUsers`). Use `allusers` only if the user asks for the documented `--allow-unauthenticated` method *and* preflight shows the org policy allows it |
| License files (licensed models) | Paths to the token, certificate chain and private key from the Admin Console (`--license-token-file`, `--license-cert-file`, `--license-key-file`) — all three or none |

### 2. Preflight (read-only)

```bash
scripts/argus-install.sh preflight --project PROJECT --inference-image URL --extproc-image URL ENV/APP
```

Checks gcloud login, project access, required APIs (Cloud Run, Compute, Network Services), finds
the app's Cloud Run service and region, finds the regional (or global) external ALB forwarding
rule, checks Private Google Access on the egress subnet, and lists any Kysira resources that
already exist. Fix every `ERROR` before continuing; if the forwarding rule is ambiguous, ask the
user which one fronts the app and pass `--forwarding-rule NAME`.

### 3. Plan — then stop and get confirmation

```bash
scripts/argus-install.sh plan <same options> ENV/APP
```

This prints every change it would make (APIs to enable, services to deploy, NEG/backend service
to create, traffic extension to attach) and a `PLAN_ID`. Existing pieces are marked
`SKIP — already exists`, so re-running is safe.

**Show the user the whole plan, in plain language, and ask for explicit confirmation.** Call out:
the project and region, which forwarding rule the extension attaches to, that this adds a
network hop on the LB path (in regional/Phase 1 mode the LB never waits on Argus), and the cost
of two always-on Cloud Run instances, and the **callout access** line (invoker IAM check off + ingress
limited to the load balancer; no `allUsers` grant). Do not proceed on silence or on a vague answer.

### 4. Apply (only after an explicit yes)

```bash
scripts/argus-install.sh apply --plan-id PLAN_ID <same options> ENV/APP
```

Add `--dry-run` to print the steps without executing. If a step fails, nothing after it runs:
read the error, fix the cause (see [GCP reference](references/gcp.md#troubleshooting)), and re-run
the same command — finished steps are skipped.

### 5. Smoke test

`apply` runs it automatically (use `--no-smoke` to skip; run it alone with `smoke`). It checks:
a benign request reaches the app; an attack-shaped request is **not** blocked (shadow mode);
the load balancer's callouts are *accepted* (no 401/403 from ext-proc); ext-proc wrote `decision` log lines; ext-proc reaches inference (no `inference error` /
circuit events); and the latest config line says `shadow`. A new extension can take several
minutes to reach the load balancer — if only the "scoring requests" check fails, wait and re-run
`smoke` before treating it as a failure. If "reaches inference" fails, the usual cause is Private
Google Access on the subnet: traffic is then passing **unscored**.

### 6. Summarise for the user

Report: what was created (service names, region, extension, forwarding rule), smoke results,
that Argus is in **shadow mode**, how to watch it (`argus-insights`), and the **rollback**
commands (`scripts/argus-install.sh rollback <same options> ENV/APP` prints them; run the first
one to restore the original traffic path immediately). Recommend 1–2 weeks of shadow
observation before considering blocking.

Watch the `degraded` share with `argus-insights`. If most decisions are degraded (regex-only),
propose this production-tested tuning rather than waiting: inference `--no-cpu-throttling
--concurrency 4 --min-instances 4 --max-instances 24` and ext-proc `INFERENCE_TIMEOUT_MS=1500`
(one deployment went from ~88% to ~1.4% degraded with no API latency or error impact). Sizing
and cost depend on traffic — confirm always-on capacity with the user. `INFERENCE_TIMEOUT_MS=1500`
is for async shadow; active mode has its own timeout ordering. See
[GCP reference](references/gcp.md#sizing-and-tuning-after-smoke).

If the user rotates the license bundle, re-run `plan`/`apply` with the new license file paths (or
add new secret versions and roll a new inference revision). A startup key-grant mTLS warning can
be harmless on an unencrypted shadow image, but rotate before enforce (a bad license fails closed)
or an encrypted image (`LICENSE_MODEL_ENCRYPTED=true`, where key-grant failure fails closed at
boot). See [GCP reference](references/gcp.md#licensing-and-rotating-the-bundle).

## AWS

An Application Load Balancer cannot call an external processor, so Argus on AWS is an **Argus
gateway**: a new ECS/Fargate service running Envoy (with the `ext_proc` filter) + `kysira-ext-proc` +
`kysira-inference` in each task, placed between your ALB and your app. The install adds the gateway,
verifies it is healthy, and then **repoints one listener rule** from your app's target group to the
gateway's. It runs in **shadow mode** (scores and logs, never blocks) but the gateway is in the
request path from day one. Full detail: [AWS reference](references/aws.md).

This skill does **not** install on EC2. For an ALB → EC2 → Docker app, use the manual
[nginx recipe](https://docs.kysira.ai/deployment-aws-ec2/) for method/URL/header scoring, or the
[Envoy-on-EC2 recipe](https://docs.kysira.ai/deployment-aws-ec2-envoy/) when request bodies must be
scored. The Envoy recipe is untested on a live instance.

Same commands and the same plan-id gate as GCP, with `--cloud aws`:

```bash
scripts/argus-install.sh preflight --cloud aws --region REGION --inference-image URL --extproc-image URL ENV/APP
scripts/argus-install.sh plan      --cloud aws <same options> ENV/APP
scripts/argus-install.sh apply     --cloud aws --plan-id PLAN_ID <same options> ENV/APP
scripts/argus-install.sh smoke     --cloud aws <same options> ENV/APP
scripts/argus-install.sh rollback  --cloud aws <same options> ENV/APP     # prints; never runs
```

`ENV/APP` — `APP` is the **ECS service** name of the app (it must sit behind an ALB listener rule).

AWS hard rules (in addition to rules 1–4 above, which apply unchanged — "gcloud" reads "the `aws` CLI"):

1. **Show the whole plan and get an explicit yes before `apply`.** Call out in plain language: the
   account and region; that the gateway adds **one proxy hop** and is a real availability
   dependency (unlike GCP's fail-open extension); that one existing object is edited — the listener
   rule or default action named in the plan; that bodies over the plan's limit get `413`; the
   always-on Fargate cost (default 2 × 4 vCPU / 8 GiB); and that licensed models are not supported.
2. **Use the user's own credentials** (`aws` as already configured; `--profile` only if the user
   names one). Confirm the **account id and region** from preflight with the user before planning.
   Never create IAM users, access keys or long-lived credentials.
3. **Never read, print or store a registry credential.** For direct-from-Artifact-Registry images the user
   creates the Secrets Manager secret themselves and gives you its **ARN** (`--registry-secret-arn`).
4. **Image access is not guessed.** On AWS there is no Admin Console registration of an AWS account
   (Image Access offers only Cloud Run and Kubernetes / Docker / other, a JSON pull key shown once), and
   ECR pull-through cache does not support Artifact Registry. Ask which mode the user wants: **own-ECR
   mirror** (they mirror `kysira-inference` and `kysira-ext-proc`; you take the ECR URIs) or **direct from
   Artifact Registry** (you take the Artifact Registry URLs and a Secrets Manager **secret ARN**
   they created from their key file). Ask only for URLs, a file path they use themselves, or the ARN —
   **never the key**, and never read or print it. If preflight reports an unreadable image, relay its
   message verbatim; do not try other registries and do not mirror images yourself.
5. **Licensed models: stop.** The script refuses `--license-*-file` on AWS. Tell the user it is not
   supported yet and point at the Kubernetes guide (EKS) or Kysira support; do not work around it.
6. **Never move traffic before the gateway's targets are healthy** (the apply step enforces it) and
   never edit the app service, its task definition, its target group or other listener rules. The
   cutover is the one allowed edit; its undo is the **first** rollback command.
7. **An org SCP or missing permission stops the install.** Report the exact denied action from the
   message; do not retry with other flags, do not edit policies, do not apply anyway.
8. If the app is not an ECS service (for example EKS), do not improvise: point to
   <https://docs.kysira.ai/deployment-kubernetes/>.

AWS inputs, beyond `env/app`: `--region` (confirm), `--inference-image` / `--extproc-image` (Admin
Console), `--upstream HOST:PORT` when preflight cannot discover how Envoy reaches the app (Cloud Map
name or Service Connect alias are found automatically; otherwise an internal NLB/ALB address),
`--registry-secret-arn` for non-ECR images, and `--base-url https://<domain>` for the smoke test when
the listener is HTTPS.

Smoke on AWS checks: the rule forwards to the gateway; gateway tasks are running and targets healthy;
a benign request reaches the app; an attack-shaped request is **not** blocked; ext-proc logged
`decision` lines to CloudWatch; no `inference error`/circuit lines; latest `config` line says `shadow`.
Roll back with the printed commands — the first restores the original traffic path.

## Azure (experimental)

Tell the user Azure support is experimental before planning, and suggest a non-production resource group
first. [references/azure.md](references/azure.md) lists how it was checked (offline: the real Azure CLI's
argument parser, the Container Apps REST spec, a KQL parser, a mock `az`); do not describe Azure as tested
on a live subscription.

Azure has no load-balancer callout (Front Door and Application Gateway cannot call an external processor),
so, as on AWS, Argus is a **gateway**: a new Container App with three containers (Envoy with `ext_proc`,
`kysira-ext-proc`, `kysira-inference`) between your entry point and your app. The install creates that app,
waits for it to be healthy, checks it answers through Envoy to your app, and then **repoints one object**:
your Front Door origin host name or your Application Gateway backend-pool server. Rollback is one command.
Full detail: [Azure reference](references/azure.md).

```bash
scripts/argus-install.sh preflight --cloud azure --subscription ID --resource-group RG --entry afd --afd-profile P --afd-origin-group G --afd-origin O --registry-identity UAI_ID --inference-image URL --extproc-image URL ENV/APP
scripts/argus-install.sh plan      --cloud azure <same options> ENV/APP
scripts/argus-install.sh apply     --cloud azure --plan-id PLAN_ID <same options> ENV/APP
scripts/argus-install.sh smoke     --cloud azure --base-url https://<your site> <same options> ENV/APP
scripts/argus-install.sh rollback  --cloud azure <same options> ENV/APP     # prints; never runs
```

`ENV/APP` — `APP` is the **Container App** name of the app (external ingress). `--entry appgw --appgw NAME
--appgw-pool NAME` replaces the `--afd-*` options for Application Gateway.

Azure hard rules (in addition to rules 1–4 above, which apply unchanged — "gcloud" reads "the `az` CLI"):

1. **Plan, then an explicit yes, then `apply --plan-id`.** Show the whole plan in plain language: the
   subscription (name **and** id, signed-in user — confirm both with the user), resource group and region;
   that the gateway adds **one proxy hop** and is a real availability dependency (unlike GCP's fail-open
   extension); the one existing object that is edited (the cutover line); that bodies over the plan's limit
   get `413`; that Envoy rewrites the `Host` header to the app's FQDN; the always-on Consumption cost
   (default 2 replicas of 3 vCPU / 6 GiB); and that licensed models are not supported.
2. **Use the user's own `az login` session.** Never create or accept a service principal secret,
   certificate, client id, token or key. If preflight says `az` is signed in as a service principal or
   managed identity, tell the user and let them decide.
3. **The script creates no identity, role assignment, key, secret or provider registration.** Where one is
   missing (resource provider, `log-analytics` extension, the pull identity or its `AcrPull`, a Key Vault
   role) preflight prints the exact command **for the user to run**; do not run it for them.
4. **Image access is not guessed.** There is no Azure option in the Admin Console (Image Access offers only
   Cloud Run and Kubernetes / Docker / other, a JSON pull key shown once). The user chooses: images in **their
   own ACR** (via `az acr import` or an ACR cache rule — you take the ACR URLs and `--registry-identity`), or
   **direct from Artifact Registry** (you take the URLs, `--registry-keyvault-secret-url` and
   `--registry-identity`; this route is **unverified** on Azure). Ask only for URLs, a Key Vault secret URL,
   an identity resource ID or a file path the user uses themselves — **never the key**, and never read or
   print it. Relay preflight's image messages verbatim; do not try other registries.
5. **Licensed models: stop.** The script refuses `--license-*-file` on Azure. Point at the Kubernetes guide
   (AKS) or Kysira support.
6. **Never move traffic before the gateway answers** (the apply step gates on revision health and a request
   through Envoy to the app) and never edit the app, its ingress or its environment. The cutover is the one
   allowed edit; its undo is the **first** rollback command.
7. **An Azure Policy denial or a missing permission stops the install.** Report the exact policy/permission
   from the message; do not retry with other flags, do not edit policy, do not apply anyway.
8. If the app is not a Container App (AKS: use <https://docs.kysira.ai/deployment-kubernetes/>; App Service
   and VMs are out of scope), or is not fronted by Front Door / Application Gateway, do not improvise.

Smoke on Azure checks: the entry points at the gateway; the gateway revision is Running/Healthy with ≥ 2
replicas; a benign request reaches the app; an attack-shaped request is **not** blocked; ext-proc logged
`decision` lines to Log Analytics (ingestion can take several minutes — re-run `smoke` before calling it a
failure); no `inference error`/circuit lines; latest `config` line says `shadow`.

## Cloud support

`--cloud gcp` (default): [references/gcp.md](references/gcp.md). `--cloud aws`:
[references/aws.md](references/aws.md). `--cloud azure` (experimental): [references/azure.md](references/azure.md).
