#!/usr/bin/env bash
# Writes image.tag of deploy/cluster/t3code.yaml on main after the image of
# commit $1 is in Harbor (.github/workflows/deploy.yml, job deploy).
set -euo pipefail
sha="${1:-}"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "usage: $0 <40-hex commit>" >&2; exit 2; }
cd "$(dirname "$0")/.."
values=deploy/cluster/t3code.yaml
title="$(git log -1 --format=%s "$sha")"

current_tag() {
  awk '/^image:/ {i=1; next} /^[^ #]/ {i=0}
    i && /^  tag:/ {gsub(/[" ]/, "", $2); print $2; exit}' "$values"
}

set_tag() {
  awk -v sha="$sha" '/^image:/ {i=1; print; next} /^[^ #]/ {i=0}
    i && /^  tag:/ {print "  tag: \"" sha "\""; next} {print}' "$values" > "$values.new"
  mv "$values.new" "$values"
}

for attempt in 1 2 3 4 5; do
  git fetch -q origin main
  git checkout -q -B main origin/main
  current="$(current_tag)"
  if [ "$current" = "$sha" ]; then
    echo "$values already names $sha"
    exit 0
  fi
  if [[ "$current" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$sha" "$current" 2>/dev/null; then
    echo "$values names $current, which is later than $sha: nothing to do"
    exit 0
  fi
  set_tag
  [ "$(current_tag)" = "$sha" ] || { echo "could not set image.tag in $values" >&2; exit 1; }
  git -c user.name="github-actions[bot]" \
    -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
    commit -q -m "deploy: $title" -m "image.tag is $sha." -- "$values"
  if git push -q origin main; then
    echo "deployed $sha: $(git rev-parse --short HEAD) on main"
    exit 0
  fi
  echo "push rejected, attempt $attempt: retrying" >&2
  sleep $((attempt * 2))
done
echo "could not push the tag commit after 5 attempts" >&2
exit 1
