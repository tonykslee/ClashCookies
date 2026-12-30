#!/usr/bin/env bash
# Make the package the operator copies to the server: bash ops/owner-console/build-package.sh [output.tar.gz]
# Line endings are normalised, so a Windows checkout gives the same files.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/../../../owner-console-setup.tar.gz}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
files=(setup.py database-role.sql admin-site.caddy)
for name in "${files[@]}"; do
  tr -d '\r' <"$here/$name" >"$work/$name"
done
(cd "$work" && sha256sum "${files[@]}" >SHA256SUMS)
tar -C "$work" -czf "$work/package.tar.gz" "${files[@]}" SHA256SUMS
cp "$work/package.tar.gz" "$out"
echo "package: $out"
sha256sum "$out"
