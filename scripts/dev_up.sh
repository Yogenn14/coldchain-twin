#!/usr/bin/env bash
# Laptop development: broker + edge + api + simulator in one terminal (Ctrl-C stops all).
# Needs mosquitto installed locally (or point MQTT_HOST at the Pi).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/backend"
PY=${PY:-python3}
[ -f models/isolation_forest.pkl ] || $PY train_model.py
pgrep -x mosquitto >/dev/null || (mosquitto -c "$ROOT/config/mosquitto.conf" -d || mosquitto -p 1883 -d)
trap 'kill 0' EXIT
$PY edge_service.py &
$PY api.py &
sleep 2
$PY simulate_esp.py --scenario "${1:-demo}" &
echo "Edge WS :8765  API :8000  –  run 'cd frontend && npm run dev' and open http://localhost:5173"
wait
