# Argus on Azure — reference

*Status: experimental.* See [What was validated](#what-was-validated-and-what-was-not) for how this
install was checked.

What `argus-install --cloud azure` does on Azure, and why. The public walkthrough it follows is the
[Azure deployment guide](https://docs.kysira.ai/deployment-azure/); this page is the condensed version
the install skill follows.

## Why it differs from GCP, and why a gateway

GCP attaches Argus to the load balancer as a **Service Extension** (Envoy `ext_proc`, called by the LB).
No Azure entry point offers the same callout, checked against Microsoft Learn on 2026-12-14 ("not stated"
is weaker than "does not exist"):

| Option | Finding | Verdict |
|---|---|---|
| Application Gateway WAF | custom rules + managed rule sets; actions Allow/Block/Log/Anomaly score; no callout stated ([overview](https://learn.microsoft.com/en-us/azure/web-application-firewall/ag/ag-overview)) | no |
| Application Gateway for Containers | WAF, JWT validation, header rewrite, request mirroring, mTLS; no callout stated; AKS only ([overview](https://learn.microsoft.com/en-us/azure/application-gateway/for-containers/overview)) | AKS only; request mirroring unexplored |
| Front Door rule sets / WAF | header/URL rewrite, redirect, caching actions; no callout stated ([rule sets](https://learn.microsoft.com/en-us/azure/frontdoor/front-door-rules-engine)) | no |
| Newer callout / "service extension" features | none found in the pages read (not a site-wide search) | none found |
| Gateway Load Balancer | VXLAN-chained third-party NVAs, HA port rules only ([overview](https://learn.microsoft.com/en-us/azure/load-balancer/gateway-overview)) | packet level; needs a TLS-terminating NVA for L7 bodies (inference) — not a fit |
| API Management `send-request` + `return-response` | synchronous external call and early reject, all tiers ([send-request](https://learn.microsoft.com/en-us/azure/api-management/send-request-policy), [return-response](https://learn.microsoft.com/en-us/azure/api-management/return-response-policy)); buffered payload 500 MiB classic vs 2 MiB v2/Consumption, Consumption request duration 30 s ([limits](https://learn.microsoft.com/en-us/azure/azure-resource-manager/management/azure-subscription-service-limits)) | **viable documented alternative, not implemented**: only for APIs behind APIM, adds a hop and cost, body limits above, no published Argus HTTP contract for it |
| AKS Istio add-on | `EnvoyFilter` allowed but outside Azure support ([about](https://learn.microsoft.com/en-us/azure/aks/istio-about), [gateway API](https://learn.microsoft.com/en-us/azure/aks/istio-gateway-api)); `WasmPlugin` blocked; `extensionProviders` allowed ([meshconfig](https://learn.microsoft.com/en-us/azure/aks/istio-meshconfig)); **`ext_proc` / `ext_authz` not mentioned** (and `ext_authz` is not the `ext_proc` Argus uses) | use the Kubernetes guide (Istio Model 2 or self-managed Envoy Model 3); the managed add-on accepting Argus's `EnvoyFilter` is **unverified** |
| Container Apps features | built-in auth is a platform sidecar on the main ingress port; no request-callout hook in the ingress feature list ([auth](https://learn.microsoft.com/en-us/azure/container-apps/authentication), [ingress](https://learn.microsoft.com/en-us/azure/container-apps/ingress-overview)); Dapr not reviewed | no |

So, as on AWS, the Azure install puts an Envoy that *does* speak `ext_proc` (the "standalone Envoy"
integration from the Kubernetes guide) in front of the app, and repoints the entry at it.

## Topology (the only supported one)

```
client → Front Door origin (or Application Gateway backend pool) ──▶ kysira-gateway (Container App, 2+ replicas)
                                                    replica = envoy ─(ext_proc gRPC, localhost)→ kysira-ext-proc ─(HTTP, localhost)→ kysira-inference
                                                                  └──▶ your Container App (unchanged), over its ingress FQDN
```

Supported: a **Container App** with **external ingress**, fronted by **Azure Front Door Standard/Premium**
(origin) or an **Application Gateway** (backend pool), in a **workload-profiles** environment that logs to
**Log Analytics**. Not supported (the script stops and says so): AKS (Kubernetes guide), App Service, VMs,
internal-only app ingress, Front Door origin groups with other enabled origins, Application Gateway pools
with other servers, moving a custom domain on the Container App's own ingress (do it by hand with the same
gateway app).

**Why a separate app, not a sidecar in the app.** A sidecar would mean editing the customer's app
definition (a new revision of *their* app) and loading a ~4 GiB model into every replica of it. A separate
gateway app leaves the app untouched and puts the cutover in the entry point, where one command undoes it.
**Why three containers in one app.** Containers of one app "share hard disk and network resources"
([containers](https://learn.microsoft.com/en-us/azure/container-apps/containers)), so Envoy, ext-proc and
inference talk over `localhost` exactly as in the AWS task (`localhost` itself is an inference from that
sentence: **unverified**). Total CPU/memory per app must be a listed Consumption combination (3.0 vCPU /
6 GiB is) and "Consumption only" environments cap an app at 2 vCPU / 4 GiB, hence the workload-profiles
requirement. **Why `minReplicas` 2**: Learn recommends "at least two" for zone distribution
([reliability](https://learn.microsoft.com/en-us/azure/reliability/reliability-azure-container-apps));
zone redundancy itself is chosen at environment creation and cannot be changed, so the script only warns.
**Why the entry point is the cutover**: `az afd origin update` / `az network application-gateway
address-pool update` repoint one host name, and the same command with the app's FQDN is the rollback.

## What the install creates

| Resource | Name (env `default` / env `prod`) | Notes |
|---|---|---|
| Container App | `kysira-gateway` / `kysira-gateway-prod` | Consumption profile, 3 containers (inference 2.0/4Gi, ext-proc 0.5/1Gi, envoy 0.5/1Gi), 2–4 replicas, external ingress :8080, `activeRevisionsMode: Single`, `KYSIRA_MODE=shadow`; tagged with a spec hash for idempotency |
| Probes | startup+liveness on inference `/health`, readiness on Envoy `/_kysira/upstream-health` | the readiness route goes **through Envoy to your app** (200–399) |
| **Cutover** | Front Door origin host name + host header, **or** Application Gateway pool server | repointed from the app's FQDN to the gateway's; original definition saved to `<out-dir>/original-entry.json` |

Nothing else. **No identity, role assignment, key, secret, log workspace or resource-provider
registration is created**; the script prints the commands for you to run where one is missing.
Everything is created with the `az` CLI, one idempotent step at a time: existing pieces are shown as
`SKIP — already exists`. Env names are limited to 17 characters, no `--` (Container App names are ≤ 32).

## Preflight checks (read-only)

- **Identity**: `az account show` → subscription (name + id) and user; subscription from `--subscription`
  or the CLI's current one (WARN: confirm it). A non-`user` identity (service principal, managed identity)
  is a WARN. The skill never takes or creates credentials.
- **CLI**: the `log-analytics` extension (provides `az monitor log-analytics query`; **not** in the core CLI —
  found by running the real az 2.85) — WARN with `az extension add -n log-analytics` if missing.
- **Providers**: `Microsoft.App` and `Microsoft.OperationalInsights` registered, else ERROR with the
  `az provider register` commands (never run).
- **App**: the Container App in `--resource-group`, its ingress FQDN, external or internal, IP restrictions
  (WARN: they can block the gateway).
- **Environment**: default domain, `zoneRedundant` (WARN if false), workload profiles (ERROR if no
  Consumption profile: 3 vCPU / 6 GiB does not fit a Consumption-only environment — use `--environment-id`
  of a workload-profiles one), log destination (WARN if not Log Analytics).
- **Entry point**: Front Door origin or Application Gateway pool resolves and points at the app (or already
  at the gateway). ERROR if the origin's host header differs from its host name, or the App Gateway backend
  settings do not "pick host name from backend address" (the gateway's ingress routes by `Host`, so it would
  answer 404 after the cutover), or the group has other enabled origins / the pool other servers.
- **Image access** (below).
- **Azure Policy** (the analogue of GCP org-policy / AWS SCP checks): assignments on the resource group
  (`az policy assignment list --disable-scope-strict-match`) matching *Container Apps should disable external
  network access* / *Container Apps environment should disable public network access* with effect `Deny` are
  an **ERROR** (the gateway needs external ingress); `Audit` is a WARN; unreadable policy is a WARN, not a
  pass. Built-in policy names are from the
  [policy reference](https://learn.microsoft.com/en-us/azure/container-apps/policy-reference).
- **Permissions**: the user's role names on the resource group (Owner / Contributor / Container Apps
  Contributor). Best effort; unreadable or reader-only is a WARN. Attaching the pull identity also needs the
  *Managed Identity Operator* role on it (general Azure RBAC knowledge, not checked).
- **Existing Kysira resources** (drives idempotency).

## Image access — what exists

Verified against the Admin Console code and release workflow (same facts as the AWS reference):

- Admin Console → Argus → Image Access → Add access offers **Google Cloud Run** (project number) and
  **Kubernetes / Docker / other** (JSON pull key, shown once). There is **no Azure option**.
- Release images are published to Artifact Registry only
  (`us-central1-docker.pkg.dev/<registry project>/kysira-agent-releases/<image>`). Tags are plain versions
  (`0.8.0`, no `v`), no `latest`. Multi-arch amd64+arm64; Container Apps runs amd64.

Routes (Microsoft Learn, 2026-12-14; **none run against Azure**). Ask the user which they want:

| | Route | Learn says | Skill input |
|---|---|---|---|
| (c) | **ACR artifact cache rule** | the upstream table lists **Google Artifact Registry (`*.pkg.dev`)** as "authenticated pulls only", Azure CLI only; credentials are a credential set whose username/password are **Key Vault secret URIs** (username `_json_key` for a JSON key); cache fills on first pull ([cache](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-artifact-cache), [CLI](https://learn.microsoft.com/en-us/azure/container-registry/artifact-cache-cli)). The CLI page's example is Docker Hub, **not GAR** — the GAR rule is extrapolated | your ACR image URLs + `--registry-identity` |
| (b) | **`az acr import`** | non-Azure private registries are supported with `--username/--password` ([import](https://learn.microsoft.com/en-us/azure/container-registry/container-registry-import-images)); Google is not named, examples pass the password inline | your ACR image URLs + `--registry-identity` |
| (a) | **Direct pull** from Artifact Registry | registries use `username` + `passwordSecretRef` ([containers](https://learn.microsoft.com/en-us/azure/container-apps/containers)); secrets may be Key Vault references ([secrets](https://learn.microsoft.com/en-us/azure/container-apps/manage-secrets)). **No page says the two combine.** **UNVERIFIED** | Artifact Registry URLs + `--registry-keyvault-secret-url` + `--registry-identity` |

Unlike AWS (whose ECR pull-through cache does not list Google), Azure's ACR artifact cache does list Google
Artifact Registry — but only as documented for the Learn page's wording above; confirm on a real registry.

The pull identity is a **user-assigned managed identity** because `az containerapp create` cannot use a
system-assigned one for secrets ("not available until after the container app is created",
[secrets](https://learn.microsoft.com/en-us/azure/container-apps/manage-secrets)); the same holds for ACR
pulls at creation. The user creates it (`az identity create`) and grants `AcrPull` on the registry; preflight
checks (read-only) that the identity exists, the registry exists, the images exist (`az acr repository show`)
and that `AcrPull` is held, and prints the fix command if not. The key itself is never an argument:
`--registry-keyvault-secret-url` rejects anything that is not a Key Vault URL, **without echoing it**.

| Image URL | What preflight does |
|---|---|
| `<acr>.azurecr.io/…` | needs `--registry-identity`; checks registry, tag and `AcrPull`; ERROR with the import/cache instructions if the tag is absent |
| `<region>-docker.pkg.dev/…` | needs `--registry-keyvault-secret-url` and `--registry-identity`, else ERROR listing the routes and the Admin Console option that exists; with them: WARN "UNVERIFIED route" |
| anything else, or two registries | ERROR |

Envoy is `envoyproxy/envoy` from Docker Hub by default (`--envoy-image` to change; mirror it to ACR if you
hit anonymous-pull limits).

## Gotchas the preflight/plan encode

- **The gateway is in the request path from day one.** Shadow mode never *blocks* and scores off the request
  path, but the request still crosses Envoy (and the gateway app's own ingress). An unhealthy gateway means no
  healthy origin. Hence ≥ 2 replicas, the health gate before cutover, and one-command rollback.
- **The ingress routes by `Host`.** Envoy rewrites `Host` to the app's FQDN (`host_rewrite_literal`) and keeps the
  original in `X-Forwarded-Host`; Front Door's origin host header / Application Gateway's backend host name must
  be the gateway's own name. Apps that read `Host` for redirects see the app FQDN.
- **The health check goes through Envoy to your app.** `apply` waits for the revision to be `Running`/`Healthy`
  with ≥ 2 replicas, then requires `https://<gateway fqdn>/_kysira/upstream-health` → 200–399, and refuses to
  cut over otherwise.
- **Request bodies over `--max-request-mb` (default 10) get `413`** — ext_proc `BUFFERED` mode makes Envoy hold
  the whole body. The ingress's own body limit is not stated by Microsoft Learn.
- **Licensed models are refused.** `kysira-inference` reads the licence certificate/key from files.
- **Model load takes about a minute** after a replica starts (startup probe allows 3 minutes); Container Apps
  has no `dependsOn`, so ext-proc may log inference errors until inference is up — it fails open.
- **Log Analytics ingestion can take several minutes**: smoke waits 90 s and says "re-run" on a miss.
- **Shadow mode + `KYSIRA_SHADOW_ASYNC=true`** answers Envoy before scoring, so shadow latency does not
  rehearse active-mode latency.

## Going active

Not done by the install. After 1–2 weeks of shadow data (use `argus-insights --cloud azure`) and only with the
user's explicit decision: change `KYSIRA_MODE` to `active` and add `INFERENCE_TIMEOUT_MS=300` on `ext-proc` in
`containerapp.yaml` (keep `KYSIRA_EXTENSION_TIMEOUT_MS=500`, below Envoy's 0.5 s `message_timeout`) and
`az containerapp update --yaml`. Mode is fixed at startup, so this is a new revision; re-applying the previous
definition goes back to shadow.

## What was validated, and what was not

Validated on 2026-12-14 with no Azure account, login or subscription:

| Check | Proves | Cannot prove |
|---|---|---|
| **Real `az` 2.85.0 argument parsing** of every command the scripts run (replayed from the mock-run recording) and every `az` command in the docs, with an **empty config dir** | flags exist, required args present, enum values valid, `--query` is valid JMESPath. The CLI rejects these before it needs a login; a good command stops at "Please run 'az login'". Found a real bug: `az monitor log-analytics query` is an extension | that a resource exists / is permitted / is accepted by the API |
| **`containerapp.yaml` through the real CLI's `--yaml` pipeline** (its loader, deserializer and attribute filters) | no key is silently dropped or altered (the CLI ignores unknown keys without a word) | acceptance by Azure |
| **`containerapp.yaml` against the REST spec** (`Microsoft.App/ContainerApps` stable `2025-07-01`, `Azure/azure-rest-api-specs`, pinned commit) | keys exist, enums allowed, no read-only property set, types match | quotas, policy, image existence, runtime |
| **Kusto parser** (`Kusto.Language`) on every KQL string (scripts and docs) | KQL syntax | table/column existence (no schema), results |
| **Mock `az` tests** (plan/confirm/apply/smoke/rollback, failure paths, idempotent re-run, key never printed) | the scripts' own logic and ordering | Azure's real behaviour |
| **Real Envoy `--mode validate`** on the generated config (where Docker exists) | structurally valid for Envoy v1.32.3 | runtime behaviour behind Container Apps |
| ARM-TTK / `az bicep build` / `az deployment group what-if|validate` | **not applicable / not run**: the install emits an `az containerapp --yaml` definition, not ARM or Bicep, and `what-if`/`validate` need a subscription | — |

Assumptions only a live run can confirm: `localhost` between containers; `host_rewrite_literal` toward the
Container Apps ingress; `xff_num_trusted_hops: 1` giving the client IP behind Front Door/Application Gateway
**and** the Container Apps ingress; Key Vault-backed secret as a registry password (route a); the GAR cache rule
(route c); readiness-probe behaviour; the revision `runningState`/`healthState`/`replicas` values the scripts
read (enum names checked against the spec; live values not); Log Analytics console-log table and column names
(`ContainerAppConsoleLogs_CL`: `ContainerAppName_s`, `ContainerName_s`, `Log_s`, per Microsoft Learn's
[log monitoring](https://learn.microsoft.com/en-us/azure/container-apps/log-monitoring) page).

### Validate on a real subscription

A free Azure account may be enough (check the Container Apps quota: 2 × 3 vCPU / 6 GiB). In a throwaway
resource group: register the two providers and `az extension add -n log-analytics`; create a workload-profiles
environment (Log Analytics logs), a demo app with external ingress and a Front Door profile with one origin;
import/cache the images into an ACR and create the pull identity with `AcrPull`; run `preflight`, read `plan`,
`apply`; check each assumption above; run `smoke`; run rollback command 1 and confirm the app serves directly.
Report differences so the *Experimental* label can be dropped.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Preflight: `az` not signed in | `az login` as yourself; this skill never takes a secret |
| Preflight: provider not registered | run the printed `az provider register` yourself |
| Preflight: Consumption-only environment | create a workload-profiles environment and pass `--environment-id` |
| Preflight: policy denies external ingress | ask your Azure admin for an exemption on the resource group; do not change policy |
| Revision `Failed`, system logs show image pull error | identity lacks `AcrPull`, tag not imported/cached, or route (a) does not work as assumed |
| Gateway health check 404 | the app's ingress did not recognise the host (rewrite not applied, IP restrictions) |
| Site 404 after cutover | origin host header / backend "pick host name from backend address" not set; roll back and fix |
| Smoke: no `decision` lines | entry still points at the app, Envoy cannot reach ext-proc (see the `envoy` console log), or ingestion lag — re-run `smoke` |
| Smoke: `inference error` / circuit | `connection`/`dial`: inference not up or crashed. `context deadline exceeded`: cold model load — re-run `smoke` after a minute |
| `apply` denied on an action | missing permission or a policy — report the exact action; do not work around it |

## Rollback

`argus-install.sh rollback --cloud azure …` **prints** the commands. The first — `az afd origin update … --host-name
<app fqdn> --origin-host-header <app fqdn>` or `az network application-gateway address-pool update … --servers <app
fqdn>` — restores your traffic path by itself. The second, `az containerapp delete -n <gateway> -g <rg> --yes`,
removes the gateway. Nothing else exists to remove.
