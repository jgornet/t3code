#!/usr/bin/env bash
# One-time CI and CD setup of t3-hub on dispatcher.k8s (step 10). Run the
# subcommands in the order of "all", then argocd-app after the first deploy.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
ctx="${KUBE_CONTEXT:-dispatcher.k8s}"
apiserver="${KUBE_APISERVER:-https://2.31.32.175}"
repo=jgornet/t3code
harbor=https://cr.jamesgornet.com
ns=t3code

k() { kubectl --context "$ctx" --server="$apiserver" --request-timeout=30s "$@"; }
h() { helm --kube-context "$ctx" --kube-apiserver "$apiserver" "$@"; }

preflight() {
  if ! k get ns >/dev/null 2>&1; then
    echo "kubectl cannot reach $ctx. The kops admin certificate lasts 18 to 48 h. Run:" >&2
    echo "  kops export kubeconfig dispatcher.k8s --admin" >&2
    exit 1
  fi
  if [ -z "$(k get nodes -l kops.k8s.io/instancegroup=nodes-fsn1 -o name)" ]; then
    echo "no node has kops.k8s.io/instancegroup=nodes-fsn1: fix hub.nodeSelector first" >&2
    exit 1
  fi
}

harbor_setup() {
  local pass pid robot id cfg
  pass="$(k -n harbor get secret harbor-admin -o jsonpath='{.data.HARBOR_ADMIN_PASSWORD}' | base64 -d)"
  api() { curl -fsS --max-time 30 -u "admin:$pass" -H 'Content-Type: application/json' "$@"; }
  pid="$(api "$harbor/api/v2.0/projects/library" | jq -r .project_id)"
  for id in $(api "$harbor/api/v2.0/robots?q=Level%3Dproject%2CProjectID%3D$pid&page_size=100" |
      jq -r '.[] | select(.name|endswith("+ci-t3code")) | .id'); do
    api -X DELETE "$harbor/api/v2.0/robots/$id"
  done
  robot="$(api -X POST "$harbor/api/v2.0/robots" -d '{
    "name": "ci-t3code", "description": "CI of github.com/jgornet/t3code",
    "duration": -1, "level": "project", "disable": false,
    "permissions": [{"kind": "project", "namespace": "library", "access": [
      {"resource": "repository", "action": "push"},
      {"resource": "repository", "action": "pull"}]}]}')"
  cfg="$(mktemp -d)"
  trap 'rm -rf "$cfg"' RETURN
  jq -r .secret <<<"$robot" | DOCKER_CONFIG="$cfg" docker login "${harbor#https://}" \
    -u "$(jq -r .name <<<"$robot")" --password-stdin >/dev/null ||
    { echo "the new robot account cannot log in" >&2; exit 1; }
  jq -r .name <<<"$robot" | gh secret set HARBOR_USER --repo "$repo"
  jq -r .secret <<<"$robot" | gh secret set HARBOR_TOKEN --repo "$repo"
  if ! api "$harbor/api/v2.0/projects/library/immutabletagrules" |
      jq -e '.[] | select(.scope_selectors.repository[0].pattern == "t3-hub")' >/dev/null; then
    api -X POST "$harbor/api/v2.0/projects/library/immutabletagrules" -d '{"disabled": false,
      "action": "immutable", "template": "immutable_template",
      "tag_selectors": [{"kind": "doublestar", "decoration": "excludes", "pattern": "buildcache"}],
      "scope_selectors": {"repository": [{"kind": "doublestar", "decoration": "repoMatches", "pattern": "t3-hub"}]}}'
  fi
  echo "HARBOR_USER and HARBOR_TOKEN set on $repo; tags of library/t3-hub are immutable"
}

runners() {
  local inst rid
  inst="$(k -n arc-runners get secret arc-github-app \
    -o jsonpath='{.data.github_app_installation_id}' | base64 -d)"
  rid="$(gh api "repos/$repo" --jq .id)"
  gh api -X PUT "/user/installations/$inst/repositories/$rid" >/dev/null
  h upgrade --install t3code-linux -n arc-runners --wait --timeout 5m \
    oci://ghcr.io/actions/actions-runner-controller-charts/gha-runner-scale-set --version 0.15.0 \
    -f "$root/deploy/cluster/arc-runners.yaml"
  echo "scale set t3code-linux serves $repo"
}

# The fork inherits the upstream workflows. Only deploy.yml may run.
workflows() {
  local listed id state path n=0 active files
  gh auth status >/dev/null 2>&1 || { echo "gh is not signed in: run gh auth login" >&2; exit 1; }
  listed="$(gh api "repos/$repo/actions/workflows?per_page=100" \
    --jq '.workflows[] | "\(.id) \(.state) \(.path)"')"
  if [ -z "$listed" ]; then
    echo "GitHub lists no workflow of $repo. Open https://github.com/$repo/actions," >&2
    echo "enable the workflows of the fork, then run: $0 workflows" >&2
    exit 1
  fi
  while read -r id state path; do
    case "$path" in .github/workflows/deploy.yml | dynamic/*) continue ;; esac
    [ "$state" = active ] || continue
    gh workflow disable "$id" --repo "$repo"
    n=$((n + 1))
  done <<<"$listed"
  active="$(gh api "repos/$repo/actions/workflows?per_page=100" \
    --jq '[.workflows[] | select(.state == "active" and (.path | startswith(".github/")))
      | .path] | join(" ")')"
  if [ -n "$active" ] && [ "$active" != .github/workflows/deploy.yml ]; then
    echo "workflows still active: $active" >&2
    exit 1
  fi
  files="$(find "$root/.github/workflows" -maxdepth 1 -name '*.yml' ! -name deploy.yml | wc -l)"
  echo "disabled $n workflows now; $files upstream workflow files in .github/workflows"
}

secrets() {
  local tmp cid csec owner
  if k -n "$ns" get secret t3code-secrets >/dev/null 2>&1; then
    echo "$ns/t3code-secrets exists. Patch one key; never rotate CLOUD_MINT_*" >&2
    return 0
  fi
  owner="${T3_OWNER_EMAIL:?set T3_OWNER_EMAIL to the Google address of the owner}"
  cid="$(k -n allchat get secret allchat-secrets -o jsonpath='{.data.GOOGLE_CLIENT_ID}' | base64 -d)"
  csec="$(k -n allchat get secret allchat-secrets -o jsonpath='{.data.GOOGLE_CLIENT_SECRET}' | base64 -d)"
  [ -n "$cid" ] && [ -n "$csec" ] || { echo "allchat-secrets has no Google client" >&2; exit 1; }
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN
  openssl genpkey -algorithm ed25519 -out "$tmp/mint.pem"
  openssl pkey -in "$tmp/mint.pem" -pubout -out "$tmp/mint.pub.pem"
  k create namespace "$ns" --dry-run=client -o yaml | k apply -f -
  k -n "$ns" create secret generic t3code-secrets \
    --from-literal="ALLOWED_EMAILS=$owner" \
    --from-literal="GOOGLE_CLIENT_ID=$cid" \
    --from-literal="GOOGLE_CLIENT_SECRET=$csec" \
    --from-literal="APNS_DELIVERY_JOB_SIGNING_SECRET=$(openssl rand -hex 32)" \
    --from-file=CLOUD_MINT_PRIVATE_KEY="$tmp/mint.pem" \
    --from-file=CLOUD_MINT_PUBLIC_KEY="$tmp/mint.pub.pem"
  echo "created $ns/t3code-secrets. Add this redirect URI to Google client $cid:"
  echo "  https://t3.jamesgornet.com/api/hub/auth/google/callback"
  echo "Patch APNS_TEAM_ID, APNS_KEY_ID and APNS_PRIVATE_KEY in when the APNs key exists."
}

argocd_app() {
  git -C "$root" fetch -q origin main
  git -C "$root" show origin/main:deploy/cluster/t3code.yaml |
    grep -q '^  tag: "[0-9a-f]\{40\}"$' ||
    { echo "main names no t3-hub image yet: wait for the first deploy commit" >&2; exit 1; }
  k apply -f "$root/deploy/argocd/t3code.yaml"
  echo "applied the Argo CD Application argocd/t3code"
}

case "${1:-}" in
  harbor) preflight; harbor_setup ;;
  runners) preflight; runners ;;
  workflows) workflows ;;
  secrets) preflight; secrets ;;
  argocd-app) preflight; argocd_app ;;
  all) preflight; workflows; harbor_setup; runners; secrets ;;
  *) echo "usage: $0 <workflows|harbor|runners|secrets|all|argocd-app>" >&2; exit 2 ;;
esac
