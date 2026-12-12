---
name: argus-install
description: Install Kysira Argus (the AI request-inspection WAF) on Google Cloud, next to a Cloud Run app that sits behind an external Application Load Balancer. Runs preflight checks, shows a plan and waits for explicit confirmation, deploys kysira-inference and kysira-ext-proc, attaches the Service Extension in shadow mode, smoke-tests it and prints rollback steps. Use when the user wants to install, set up, deploy or add Argus / Kysira to a GCP environment.
license: Proprietary — Kysira Corporation
compatibility: Needs the gcloud CLI authenticated as the user, curl, and bash. GCP only today; AWS is a stub.
metadata:
  product: argus
  cloud: gcp
---

# Install Argus on GCP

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

## Cloud support

`--cloud gcp` (default) is implemented. `--cloud aws` exits with "not implemented" — see
[AWS reference](references/aws.md). Cloud-specific commands and gotchas live in
[references/gcp.md](references/gcp.md).
