#!/bin/bash
set -euo pipefail
set -a
source /opt/hyyd-orders-initialization/20261009/runtime.env
set +a
export PYTHONIOENCODING=utf-8
exec /usr/bin/python3 -u /opt/hyyd-orders-initialization/20261009/daily-sync/daily_sync.py --state /opt/hyyd-orders-initialization/20261009/daily-sync-state.json --source-script /opt/hyyd-orders-initialization/20261009/daily-sync/read_incremental_source.js --container hyyd_demo-huanyu-backend-1
