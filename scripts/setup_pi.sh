#!/usr/bin/env bash
# One-shot provisioning for the Raspberry Pi 3 edge gateway.
# Run on the Pi from the project root:   bash scripts/setup_pi.sh
# Assumes Raspberry Pi OS Lite (Bookworm, 64-bit recommended) and user "pi".
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
echo "==> project: $ROOT"

echo "==> apt packages"
sudo apt-get update
sudo apt-get install -y mosquitto mosquitto-clients python3-venv python3-dev sqlite3

echo "==> mosquitto config"
sudo cp "$ROOT/config/mosquitto.conf" /etc/mosquitto/conf.d/coldchain.conf
sudo systemctl enable --now mosquitto
sudo systemctl restart mosquitto

echo "==> python venv"
cd "$ROOT/backend"
python3 -m venv .venv
.venv/bin/pip install --upgrade pip wheel
.venv/bin/pip install -r requirements.txt
[ -f .env ] || cp .env.example .env

echo "==> training Isolation Forest ON the Pi (pickle must match this sklearn build)"
.venv/bin/python train_model.py

if [ ! -d "$ROOT/frontend/dist" ]; then
  echo "!!  frontend/dist missing – build it on your laptop (npm ci && npm run build) and copy it to $ROOT/frontend/dist"
fi

echo "==> systemd services"
sed "s#/home/pi/coldchain-twin#$ROOT#g; s#User=pi#User=$USER#" "$ROOT/deploy/systemd/coldchain-edge.service" | sudo tee /etc/systemd/system/coldchain-edge.service >/dev/null
sed "s#/home/pi/coldchain-twin#$ROOT#g; s#User=pi#User=$USER#" "$ROOT/deploy/systemd/coldchain-api.service"  | sudo tee /etc/systemd/system/coldchain-api.service  >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now coldchain-edge coldchain-api

IP=$(hostname -I | awk '{print $1}')
echo
echo "Done.  Dashboard:  http://$IP:8000      WebSocket: ws://$IP:8765     MQTT: $IP:1883"
echo "Logs:   journalctl -u coldchain-edge -f"
echo "Test:   cd backend && .venv/bin/python simulate_esp.py --scenario demo"
