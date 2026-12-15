#!/bin/bash
# Emit literal Docker build arguments without evaluating the settings as shell.
set -euo pipefail

settings="$(dirname "$0")/standalone.args"
line_no=0
args=()
keys=()
while IFS= read -r line || [ -n "$line" ]; do
  line_no=$((line_no + 1))
  if [[ "$line" =~ ^[[:space:]]*(#|$) ]]; then continue; fi
  if ! [[ "$line" =~ ^[A-Z][A-Z0-9_]*=[^[:space:]\"\']*$ ]]; then
    printf '%s:%s: expected a KEY=VALUE build argument\n' "$settings" "$line_no" >&2
    exit 2
  fi
  case "$line" in
    NODE_DEV_IMAGE=docker.io/library/node:?*|NODE_RUNTIME_IMAGE=docker.io/library/node:?*|BRANDING=neutral|CLAUDE_CODE_VERSION=|BUILD_PROFILE=standalone) ;;
    *)
      printf '%s:%s: unexpected standalone build argument\n' "$settings" "$line_no" >&2
      exit 2 ;;
  esac
  keys+=("${line%%=*}")
  args+=("$line")
done < "$settings"

expected=$(printf '%s\n' BRANDING BUILD_PROFILE CLAUDE_CODE_VERSION NODE_DEV_IMAGE NODE_RUNTIME_IMAGE)
if [[ "$(printf '%s\n' ${keys[@]+"${keys[@]}"} | LC_ALL=C sort)" != "$expected" ]]; then
  printf '%s: expected each standalone build argument once\n' "$settings" >&2
  exit 2
fi
printf '%s\n' "${args[@]}"
