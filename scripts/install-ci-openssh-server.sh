#!/usr/bin/env bash
set -euo pipefail

# The hosted image also configures unrelated third-party package feeds.
# Use its Ubuntu sources for both operations, without changing runner config.
ubuntu_sources=/etc/apt/sources.list.d/ubuntu.sources
if [[ ! -s "$ubuntu_sources" ]]; then
  echo "Missing hosted Ubuntu runner sources: $ubuntu_sources" >&2
  exit 1
fi
apt_sources=(-o "Dir::Etc::SourceList=$ubuntu_sources" -o Dir::Etc::SourceParts=-)
sudo apt-get "${apt_sources[@]}" update --error-on=any
sudo apt-get "${apt_sources[@]}" install --yes --no-install-recommends openssh-server
