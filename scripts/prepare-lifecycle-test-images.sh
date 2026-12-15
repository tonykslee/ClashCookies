#!/usr/bin/env bash
set -euo pipefail
runtime_platform="${1:?runtime platform}"
runtime_image="${2:?digest-pinned Node runtime image}"
postgres_image="${3:?PostgreSQL test image}"
case "$runtime_image" in
  node:20-bookworm@sha256:*) ;;
  *) echo "lifecycle runtime image must remain digest-pinned" >&2; exit 1 ;;
esac
docker pull --platform "$runtime_platform" "$runtime_image"
docker pull --platform "$runtime_platform" "$postgres_image"
