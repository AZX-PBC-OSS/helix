#!/usr/bin/env bash
#
# Run typecheck, lint, formatting, the OpenAPI spec check, types packaging, docs build, and tests. Run every selected step
# even if one fails, then report timings and exit non-zero on any failure.
#
# Usage:
#   ./check-and-lint.sh                        # all checks
#   ./check-and-lint.sh --fix                  # fix lint/format first
#   ./check-and-lint.sh typecheck lint format  # selected checks
#   ./check-and-lint.sh test -- --shard=1/3    # pass arguments to Vitest
#
# CI uses this script for both jobs: static runs typecheck/lint/format/openapi/docs;
# test runs the suite. Arguments after -- require test as the only selected step.


set -uo pipefail

cd "$(dirname "$0")"

ALL_STEPS=(typecheck lint refs format openapi pack-types docs test)

FIX=0
STEPS=()
# Extra args for the test step, everything after a literal `--`.
TEST_ARGS=()

while [[ $# -gt 0 ]]; do
  if [[ "$1" == "--" ]]; then
    shift
    TEST_ARGS=("$@")
    break
  fi
  arg="$1"
  shift
  case "${arg}" in
    --fix)
      FIX=1
      ;;
    -h | --help)
      # Reprint the header comment block, minus the shebang and the leading "# ".
      awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"
      exit 0
      ;;
    -*)
      echo "unknown option: ${arg}" >&2
      echo "usage: $0 [--fix] [${ALL_STEPS[*]}]" >&2
      exit 2
      ;;
    *)
      # shellcheck disable=SC2076 # literal match is intended
      if [[ ! " ${ALL_STEPS[*]} " =~ " ${arg} " ]]; then
        echo "unknown step: ${arg}" >&2
        echo "usage: $0 [--fix] [${ALL_STEPS[*]}]" >&2
        exit 2
      fi
      STEPS+=("${arg}")
      ;;
  esac
done

if [[ "${#STEPS[@]}" -eq 0 ]]; then
  STEPS=("${ALL_STEPS[@]}")
fi

# Passthrough args only make sense for a lone `test` step — see the header.
if [[ "${#TEST_ARGS[@]}" -gt 0 && "${STEPS[*]}" != "test" ]]; then
  echo "args after -- apply to the test step, so 'test' must be the only step named" >&2
  echo "usage: $0 [--fix] [${ALL_STEPS[*]}] [-- <vitest args>]" >&2
  exit 2
fi

# Track failures so we can run every step and report at the end.
FAILED=()
# Per-step wall time, collected for the summary line.
TIMINGS=()

wants() {
  # shellcheck disable=SC2076 # literal match is intended
  [[ " ${STEPS[*]} " =~ " $1 " ]]
}

run_step() {
  local name="$1"
  shift
  local start=${SECONDS}
  echo ""
  echo "▶ ${name}"
  echo "  \$ $*"
  if "$@"; then
    local elapsed=$((SECONDS - start))
    echo "✔ ${name} passed (${elapsed}s)"
  else
    local elapsed=$((SECONDS - start))
    echo "✗ ${name} FAILED (${elapsed}s)"
    FAILED+=("${name}")
  fi
  TIMINGS+=("${name}=${elapsed}s")
}

TOTAL_START=${SECONDS}

if [[ "${FIX}" -eq 1 ]]; then
  echo "Auto-fixing lint + formatting before checks..."
  pnpm lint:fix || true
  # --log-level warn: `prettier --write` otherwise names all ~300 files it looked
  # at, which buries every warning the steps below emit. The format step re-checks.
  pnpm format --log-level warn || true
  pnpm openapi || true
fi

wants typecheck && run_step "typecheck" pnpm typecheck
wants lint && run_step "lint" pnpm lint
# The shipwright workflow tree (gitignored via .git/info/exclude) carried
# machine-local planning identifiers — an initiative id and task ids of the
# shape I-xx / T-nnnn — that once leaked into comments and citation marks. No
# clone can resolve them, so tracked files stay free of the pattern. Listing
# tracked files only keeps untracked build output and the .shipwright tree
# itself out of the scan.
wants refs && run_step "refs" bash -c 'if git ls-files -z | xargs -0 grep -nIE "(^|[^A-Za-z0-9])(I-[0-9]{2,}|T-[0-9]{3,})([^A-Za-z0-9]|$)"; then echo "machine-local planning identifiers (I-xx / T-nnnn) found above — remove them"; exit 1; fi'
wants format && run_step "format" pnpm format:check
# The committed OpenAPI documents must match what the route contracts generate
# (ADR-0054). `--fix` regenerates them; this step only compares.
wants openapi && run_step "openapi" pnpm openapi:check
# Validate the published types artifact locally; CI runs this in its own job.
wants pack-types && run_step "pack-types" pnpm --filter @azx-pbc/helix-types test:package
# The VitePress build fails on a dead internal link or an unrenderable page,
# so a broken docs change goes red here instead of at the Pages deploy after
# merge. Needs no services, so CI gates it with the static steps.
wants docs && run_step "docs" pnpm --filter @azx-pbc/docs-site build
# `pnpm test --shard=…`, NOT `pnpm test -- --shard=…`: pnpm swallows args after
# a second `--` and vitest never sees them, so the shard silently runs the whole
# suite and the job still goes green. Verified — do not "fix" this to the `--`
# form.
# `${TEST_ARGS[@]+"${TEST_ARGS[@]}"}` instead of plain "${TEST_ARGS[@]}": with
# `set -u`, bash < 4.4 aborts on expanding an empty array as if it were unset.
wants test && run_step "tests" pnpm test ${TEST_ARGS[@]+"${TEST_ARGS[@]}"}

echo ""
echo "────────────────────────────────────────"
echo "timing: ${TIMINGS[*]} total=$((SECONDS - TOTAL_START))s"
if [[ "${#FAILED[@]}" -eq 0 ]]; then
  echo "✔ All checks passed"
  exit 0
else
  echo "✗ ${#FAILED[@]} step(s) failed: ${FAILED[*]}"
  exit 1
fi
