#!/usr/bin/env bash
# Prints the GitHub release notes for a tag: .github/release-notes.md with
# {{VERSION}}, {{TAG}} and {{REPO}} filled in, followed by the commits since the
# previous release tag. Needs the full git history (actions/checkout fetch-depth: 0).
#
# Usage: scripts/release-notes.sh <tag> [owner/repo]
set -euo pipefail

tag="${1:?usage: release-notes.sh <tag> [owner/repo]}"
repo="${2:-${GITHUB_REPOSITORY:?pass owner/repo or set GITHUB_REPOSITORY}}"
version="${tag#v}"
root="$(cd "$(dirname "$0")/.." && pwd)"

sed -e "s#{{VERSION}}#${version}#g" \
    -e "s#{{TAG}}#${tag}#g" \
    -e "s#{{REPO}}#${repo}#g" \
    "$root/.github/release-notes.md"

# A stable release lists everything since the previous stable release, skipping
# any pre-releases (v1.2.0-beta.1) in between. A pre-release compares with the
# tag just before it.
exclude=()
if [[ "$tag" != *-* ]]; then exclude=(--exclude 'v*-*'); fi
prev="$(git -C "$root" describe --tags --abbrev=0 --match 'v*' "${exclude[@]+"${exclude[@]}"}" "${tag}^" 2>/dev/null || true)"

if [[ -n "$prev" ]]; then
  echo
  echo "## Changes since ${prev}"
  echo
  git -C "$root" log --no-merges --format='- %s (%h)' "${prev}..${tag}"
  echo
  echo "**Full changelog:** https://github.com/${repo}/compare/${prev}...${tag}"
fi
