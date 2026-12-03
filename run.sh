#!/usr/bin/env bash
# Starts Models monitor on http://localhost:8480 (the hub's ▶ Start runs this).
cd "$(dirname "$0")" && exec python3 server.py "$@"
