# The OpenTofu providers every repository on the tofu suite runs with, at one version each
# (IB-3). A repository declares the providers it uses by source alone, with no version: this
# set decides them, and the suite gives every repository this directory's lock before
# `tofu init -lockfile=readonly` (common.mjs). The lock beside this file is written by CI only
# (providers.mjs, .forgejo/workflows/tofu-providers.yml), never by hand: a pull request that
# changes this file gets its lock pushed by CI. A repository needing a provider not here adds
# it here.
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "4.71.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = "3.8.0"
    }
    azapi = {
      source  = "azure/azapi"
      version = "2.9.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "3.9.0"
    }
    external = {
      source  = "hashicorp/external"
      version = "2.3.5"
    }
    github = {
      source  = "integrations/github"
      version = "6.12.1"
    }
    vault = {
      source  = "hashicorp/vault"
      version = "5.13.0"
    }
    # infra-bootstrap's Argo CD install and root app on infra-aks (PIPT-89).
    helm = {
      source  = "hashicorp/helm"
      version = "3.3.0"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "3.6.0"
    }
    # Nelson's fork of svalabs/forgejo, with import for forgejo_repository_action_variable,
    # forgejo_actions_runner(s) with every runner listed (FORGEJO-66), forgejo_authorized_integration (AVATARS-6),
    # forgejo_repository_topics and forgejo_repository_archive (PIPT-78), and
    # forgejo_repository_manual_merge (ATT-55); a repository's move to another owner an update of
    # its topics, archive and manual-merge, and writes that refuse a redirect (ORD-23);
    # forgejo_package_cleanup_rule, an owner's cleanup rule for one type of package (SES-1006);
    # forgejo_repository_visibility, a repository's visibility declared (ORD-1122).
    forgejo = {
      source  = "artifacts.home.romaine.life/romaine-life/forgejo"
      version = "1.7.11"
    }
    openproject = {
      source  = "artifacts.home.romaine.life/romaine-life/openproject"
      version = "0.1.0"
    }
    # infra-bootstrap's tailnet policy file (tofu/tailnet.tf, IB-27).
    tailscale = {
      source  = "tailscale/tailscale"
      version = "0.30.0"
    }
  }
}
