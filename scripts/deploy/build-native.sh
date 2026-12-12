#!/bin/sh
# Run after the Node build in a clean checkout. No compiler runs on the host.
set -eu
umask 022
cd "$(dirname "$0")/../.."
test "$(uname -s)" = Linux
test -f .output/server/index.mjs
sh scripts/landlock/build.sh
export CGO_ENABLED=0 GOWORK=off GOTOOLCHAIN=local GOPROXY=off
go -C scripts/deploy/switch build -trimpath -buildvcs=false -ldflags='-s -w' \
  -o ../../../.output/hilbert-deploy .
