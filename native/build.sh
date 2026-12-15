#!/bin/sh
set -eu

# Search is optional. Don't trigger an interactive developer-tools install.
[ "$(uname -s)" = Darwin ] || exit 0
if ! /usr/bin/xcode-select -p >/dev/null 2>&1; then
  rm -f dist/wu-entries
  echo 'Wu: install Apple Command Line Tools to enable project search.' >&2
  exit 0
fi

tmp=$(mktemp -d dist/.entries.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
/usr/bin/xcrun clang -std=c11 -Wall -Wextra -Werror -O2 native/entries.c -o "$tmp/wu-entries"
mv "$tmp/wu-entries" dist/wu-entries
