#!/usr/bin/env bash
set -u

emit() {
  local value="$1"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf 'run=%s\n' "$value" >> "$GITHUB_OUTPUT"
  else
    printf 'run=%s\n' "$value"
  fi
}

run_suite() {
  printf '%s; running full test suite.\n' "$1" >&2
  emit true
  exit 0
}

tmp=$(mktemp "${TMPDIR:-/tmp}/should-run-tests.XXXXXX" 2>/dev/null) \
  || run_suite "Could not create temporary file"
trap 'rm -f "$tmp"' EXIT

case "${GITHUB_EVENT_NAME:-}" in
  pull_request)
    base=$(git merge-base HEAD^1 HEAD^2 2>/dev/null) \
      || run_suite "Could not find pull request merge base"
    git -c core.quotepath=false diff --name-only --no-renames -z "$base" HEAD^2 -- >"$tmp" 2>/dev/null \
      || run_suite "Could not diff pull request changes"
    ;;
  push)
    before="${GITHUB_BEFORE_SHA:-}"
    if ! [[ "$before" =~ ^[0-9a-f]{40,64}$ && "$before" =~ [1-9a-f] ]] \
      || ! git rev-parse --verify --quiet "${before}^{commit}" >/dev/null 2>&1; then
      run_suite "Could not verify push base commit"
    fi
    git -c core.quotepath=false diff --name-only --no-renames -z "$before" HEAD -- >"$tmp" 2>/dev/null \
      || run_suite "Could not diff push changes"
    ;;
  *)
    run_suite "Event '${GITHUB_EVENT_NAME:-}' is not pull_request or push"
    ;;
esac

count=0
while IFS= read -r -d '' path; do
  count=$((count + 1))
  case "$path" in
    docs/*)
      ;;
    SKILL.md | */*)
      run_suite "Non-doc path changed ($path)"
      ;;
    *.md)
      ;;
    *)
      run_suite "Non-doc path changed ($path)"
      ;;
  esac
done <"$tmp"

if [ "$count" -eq 0 ]; then
  run_suite "No changed files detected"
fi

echo "Docs-only change ($count file(s)); skipping full test suite." >&2
emit false
