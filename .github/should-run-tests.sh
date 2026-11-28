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

tmp=$(mktemp "${TMPDIR:-/tmp}/should-run-tests.XXXXXX" 2>/dev/null) || {
  echo "Could not create temporary file; running full test suite." >&2
  emit true
  exit 0
}
trap 'rm -f "$tmp"' EXIT

if [ "${GITHUB_EVENT_NAME:-}" = "pull_request" ]; then
  base=$(git merge-base HEAD^1 HEAD^2 2>/dev/null) || {
    echo "Could not find pull request merge base; running full test suite." >&2
    emit true
    exit 0
  }
  git -c core.quotepath=false diff --name-only --no-renames -z "$base" HEAD^2 -- >"$tmp" 2>/dev/null || {
    echo "Could not diff pull request changes; running full test suite." >&2
    emit true
    exit 0
  }
elif [ "${GITHUB_EVENT_NAME:-}" = "push" ]; then
  before="${GITHUB_BEFORE_SHA:-}"
  if ! [[ "$before" =~ ^[0-9a-f]{40,64}$ && "$before" =~ [1-9a-f] ]] \
    || ! git rev-parse --verify --quiet "${before}^{commit}" >/dev/null 2>&1; then
    echo "Could not verify push base commit; running full test suite." >&2
    emit true
    exit 0
  fi
  git -c core.quotepath=false diff --name-only --no-renames -z "$before" HEAD -- >"$tmp" 2>/dev/null || {
    echo "Could not diff push changes; running full test suite." >&2
    emit true
    exit 0
  }
else
  echo "Event '${GITHUB_EVENT_NAME:-}' is not pull_request or push; running full test suite." >&2
  emit true
  exit 0
fi

count=0
while IFS= read -r -d '' path; do
  count=$((count + 1))
  case "$path" in
    SKILL.md)
      echo "Non-doc path changed ($path); running full test suite." >&2
      emit true
      exit 0
      ;;
    docs/*)
      ;;
    */*)
      echo "Non-doc path changed ($path); running full test suite." >&2
      emit true
      exit 0
      ;;
    *.md)
      ;;
    *)
      echo "Non-doc path changed ($path); running full test suite." >&2
      emit true
      exit 0
      ;;
  esac
done <"$tmp"

if [ "$count" -eq 0 ]; then
  echo "No changed files detected; running full test suite." >&2
  emit true
  exit 0
fi

echo "Docs-only change ($count file(s)); skipping full test suite." >&2
emit false
