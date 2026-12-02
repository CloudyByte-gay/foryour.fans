variable "project_id" {
  type        = string
  description = "GCP project ID to deploy into."
}

variable "region" {
  type        = string
  description = "Region for Cloud Run, Cloud SQL, Artifact Registry, and the GCS bucket. Use an always-free-tier region (us-central1 / us-east1 / us-west1) so the ingest e2-micro is free."
  default     = "us-central1"
}

variable "zone" {
  type        = string
  description = "Zone for the ingest Compute Engine VM."
  default     = "us-central1-b"
}

variable "name_prefix" {
  type        = string
  description = "Prefix for resource names."
  default     = "ffans"
}

variable "site_url" {
  type        = string
  description = "Public origin the web app is served from, e.g. https://foryour.fans. Used for PUBLIC_URL / CORS_ORIGIN / NEXT_PUBLIC_SITE_URL. Must be HTTPS and have no trailing slash."

  validation {
    condition     = can(regex("^https://[^/]+$", var.site_url))
    error_message = "site_url must be an https:// origin with no trailing slash."
  }
}

variable "domain" {
  type        = string
  description = "Optional. Custom domain to map to the web Cloud Run service (no scheme). Leave empty to skip domain mapping and use the run.app URL."
  default     = ""
}

# ---------------------------------------------------------------------------
# DNS. When manage_dns = true, Terraform writes the records the Cloud Run
# domain mapping asks for (from google_cloud_run_domain_mapping.web) into a
# Cloudflare zone, instead of you copying them out of `terraform output
# web_domain_dns` by hand. Requires var.domain to be set. See dns.tf.
# ---------------------------------------------------------------------------

variable "manage_dns" {
  type        = bool
  description = "true: manage the web custom-domain DNS records in Cloudflare (dns.tf). Requires domain, cloudflare_api_token and cloudflare_zone_id."
  default     = false
}

variable "cloudflare_api_token" {
  type        = string
  description = "Cloudflare API token with Zone:Read + DNS:Edit on the zone owning var.domain. Only used when manage_dns = true. Prefer passing via TF_VAR_cloudflare_api_token."
  sensitive   = true
  default     = ""
}

variable "cloudflare_zone_id" {
  type        = string
  description = "Cloudflare Zone ID for var.domain's zone (Cloudflare dashboard -> your domain -> API section, right sidebar). Only used when manage_dns = true."
  default     = ""
}

variable "dns_zone" {
  type        = string
  description = "Apex of the Cloudflare zone that owns var.domain, e.g. \"foryour.fans\". Leave empty when var.domain IS the zone apex. Only used when manage_dns = true."
  default     = ""
}

variable "cloudflare_proxied" {
  type        = bool
  description = "Route the web custom domain through Cloudflare's proxy (orange cloud). Keep false: Cloud Run manages its own TLS cert and needs the records unproxied for domain verification and issuance. Flip to true only after the mapping shows CERTIFICATE_PROVISIONED."
  default     = false
}

# ---------------------------------------------------------------------------
# fans.foryour.* Lexicon authority DNS (docs/lexicon-authority.md). Two
# `_lexicon.*` TXT records that make our Lexicon schemas resolvable on the
# open AT network. Independent of manage_dns so it can be cut over on its
# own schedule. Requires cloudflare_api_token + cloudflare_zone_id for the
# zone that owns `foryour.fans`. See dns.tf.
# ---------------------------------------------------------------------------

variable "manage_lexicon_authority_dns" {
  type        = bool
  description = "true: manage the two _lexicon.* TXT records for the fans.foryour.* Lexicon authority in Cloudflare (dns.tf). Requires cloudflare_api_token + cloudflare_zone_id."
  default     = false
}

variable "lexicon_authority_did" {
  type        = string
  description = "The did= value published in the _lexicon.* TXT records. Must match LEXICON_AUTHORITY_DID in packages/lexicons/src/authority.ts."
  default     = "did:web:foryour.fans"
}

# ---------------------------------------------------------------------------
# GitHub Actions CI. When enabled, github-wif.tf provisions Workload Identity
# Federation + the `ffans-ci` service account so .github/workflows/build.yml
# can push images keylessly. `ffans-ci` can ONLY push to the image repo —
# releases stay a human `terraform apply`.
# ---------------------------------------------------------------------------

variable "enable_github_wif" {
  type        = bool
  description = "Provision Workload Identity Federation + the ffans-ci service account for GitHub Actions image builds (github-wif.tf)."
  default     = true
}

variable "github_repo" {
  type        = string
  description = "owner/repo whose GitHub Actions may federate in as ffans-ci. Only used when enable_github_wif = true."
  default     = "CloudyByte-gay/foryour.fans"
}

# ---------------------------------------------------------------------------
# Container images. Build & push with .github/workflows/build.yml (keyless,
# on push to main) or infrastructure/gcp/cloudbuild.yaml (manual fallback —
# see docs/deployment-gcp.md, Step 6), then pass the tags here.
# ---------------------------------------------------------------------------

variable "deploy_services" {
  type        = bool
  description = "First apply on a brand-new project: set false so Terraform provisions the SA / registry / DB / secrets / bucket WITHOUT the Cloud Run services & ingest VM (whose images don't exist yet). Build & push the images, then set true and apply again."
  default     = true
}

variable "api_image" {
  type        = string
  description = "Full image ref for the apps/api runtime image (…/api:TAG). Required when deploy_services = true."
  default     = ""
}

variable "api_migrate_image" {
  type        = string
  description = "Full image ref for the apps/api migrate image (…/api:TAG-migrate). Required when deploy_services = true."
  default     = ""
}

variable "web_image" {
  type        = string
  description = "Full image ref for the apps/web image (…/web:TAG). Must have been built with --build-arg API_INTERNAL_URL set to the api service URL (see docs/deployment-gcp.md). Required when deploy_services = true."
  default     = ""
}

# ---------------------------------------------------------------------------
# Redis for apps/api (sessions / OAuth state / rate-limit). By default
# Terraform provisions a Memorystore instance on the private VPC (see
# redis.tf). Set create_redis = false to skip that and point the API at an
# external endpoint via redis_url instead — e.g. to stop the Memorystore
# spend while a deployment is idle.
# ---------------------------------------------------------------------------

variable "create_redis" {
  type        = bool
  description = "true: provision a Memorystore instance (redis.tf). false: don't — you must then set redis_url to an external endpoint. apps/api has no 'no Redis' mode."
  default     = true
}

variable "redis_url" {
  type        = string
  description = "External redis:// or rediss:// URL, used ONLY when create_redis = false. Leave empty when Terraform provisions Memorystore."
  sensitive   = true
  default     = ""
}

variable "redis_tier" {
  type        = string
  description = "Memorystore tier. BASIC (single node, cheapest) or STANDARD_HA (replicated failover). Only used when create_redis = true."
  default     = "BASIC"
}

variable "redis_memory_size_gb" {
  type        = number
  description = "Memorystore capacity in GB. 1 is the BASIC-tier floor (~$35/mo in us-central1). Only used when create_redis = true."
  default     = 1
}

variable "admin_dids" {
  type        = string
  description = "Comma-separated AT Protocol DIDs promoted to ADMIN on login. Empty = no admins."
  default     = ""
}

# ---------------------------------------------------------------------------
# Sizing — bump these as usage grows (see docs/deployment-gcp.md "Scaling").
# ---------------------------------------------------------------------------

variable "db_tier" {
  type        = string
  description = "Cloud SQL machine tier. db-f1-micro is the cheapest; db-g1-small / db-custom-N-M for growth."
  default     = "db-f1-micro"
}

variable "db_disk_size_gb" {
  type        = number
  description = "Cloud SQL data disk size in GB."
  default     = 10
}

variable "db_availability_type" {
  type        = string
  description = "ZONAL (cheapest, no failover) or REGIONAL (HA). Flip to REGIONAL at Stage 2."
  default     = "ZONAL"
}

variable "cloud_sql_enabled" {
  type        = bool
  description = "Keep the managed Cloud SQL instance (database.tf). Set false only after database_host = \"vm\" is live and verified: this DESTROYS the instance (needs db_deletion_protection = false first)."
  default     = true
}

variable "vm_postgres" {
  type        = bool
  description = "Run Postgres in a container on the ingest e2-micro, data on a separate persistent disk with daily snapshots. Removes the ~$10/mo Cloud SQL bill once cut over. See docs/deployment-gcp.md, \"Moving Postgres onto the ingest VM\"."
  default     = false
}

variable "database_host" {
  type        = string
  description = "Which Postgres DATABASE_URL points at: \"cloudsql\" (needs cloud_sql_enabled) or \"vm\" (needs vm_postgres)."
  default     = "cloudsql"

  validation {
    condition     = contains(["cloudsql", "vm"], var.database_host)
    error_message = "database_host must be \"cloudsql\" or \"vm\"."
  }
}

variable "vm_postgres_disk_size_gb" {
  type        = number
  description = "Data disk for VM-hosted Postgres. Boot (10) + this must stay <= 30 GB to remain in the always-free standard-PD allowance."
  default     = 20
}

variable "db_deletion_protection" {
  type        = bool
  description = "Block `terraform destroy` from deleting the database. Keep true outside throwaway environments."
  default     = true
}

variable "api_cpu" {
  type    = string
  default = "1"
}

variable "api_memory" {
  type    = string
  default = "512Mi"
}

variable "api_max_instances" {
  type        = number
  description = "MUST stay 1 until the in-process AT OAuth lock is replaced with a distributed lock (see docs/deployment-gcp.md constraint 2)."
  default     = 1
}

variable "api_min_instances" {
  type        = number
  description = "0 = scale to zero (cold starts). 1 to keep it warm."
  default     = 0
}

variable "web_cpu" {
  type    = string
  default = "1"
}

variable "web_memory" {
  type    = string
  default = "512Mi"
}

variable "web_max_instances" {
  type    = number
  default = 4
}

variable "web_min_instances" {
  type    = number
  default = 0
}

variable "ingest_machine_type" {
  type        = string
  description = "e2-micro is always-free-tier eligible in us-central1/us-east1/us-west1."
  default     = "e2-micro"
}

variable "jetstream_url" {
  type    = string
  default = "wss://jetstream.us-east.bsky.network/subscribe"
}

# ---------------------------------------------------------------------------
# Optional budget alert.
# ---------------------------------------------------------------------------

variable "billing_account" {
  type        = string
  description = "Billing account ID (e.g. 012345-6789AB-CDEF01) to attach a budget alert to. Empty = no budget resource."
  default     = ""
}

variable "budget_amount_usd" {
  type    = number
  default = 25
}

variable "budget_alert_emails" {
  type        = list(string)
  description = "Email addresses to notify on budget thresholds (via a Monitoring notification channel)."
  default     = []
}

# ---- atproto Spaces (docs/spaces-rollout.md) ----
# Off by default. The API refuses ATPROTO_SPACES_ENABLED under
# NODE_ENV=production; this stack runs NODE_ENV=development (main.tf).
# Turning it on also turns on CREATOR_OWNED_PDS_ENABLED, which is
# SITE-WIDE: every creator's public posts dual-publish to Bluesky and likes
# are written to likers' own repos.
variable "spaces_enabled" {
  type        = bool
  description = "Enable atproto Spaces (private posts in creators' own accounts) for the cohort below."
  default     = false
}

variable "spaces_creator_dids" {
  type        = string
  description = "Comma-separated creator DIDs in the Spaces cohort (ATPROTO_SPACES_CREATOR_DIDS)."
  default     = ""
}

variable "spaces_supported_hosts" {
  type        = string
  description = "Comma-separated PDS hostnames probed for Spaces support (ATPROTO_SPACES_SUPPORTED_HOSTS)."
  default     = ""
}
