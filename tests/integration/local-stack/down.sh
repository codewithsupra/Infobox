#!/usr/bin/env bash
cd "$(dirname "$0")"
docker rm -f vibemail-test-pg vibemail-test-rest >/dev/null 2>&1 || true
docker network rm vibemail-test-net >/dev/null 2>&1 || true
[ -f .proxy.pid ] && kill "$(cat .proxy.pid)" 2>/dev/null; rm -f .proxy.pid
