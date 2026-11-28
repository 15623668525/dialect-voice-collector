#!/usr/bin/env bash
# 在目标服务器上以 root 执行（先上传本项目到 /opt/corpus-collector）
# 用法：PUBLIC_IP=<公网地址> bash deploy/deploy.sh <ADMIN_TOKEN>
set -euo pipefail

APP_DIR="/opt/corpus-collector"
TOKEN="${1:-}"
PUBLIC_IP="${PUBLIC_IP:-}"
NODE_BIN="$(command -v node || true)"

if [ -z "$NODE_BIN" ]; then
  echo "未检测到 Node.js，请先安装 Node 18+（例如：curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs）"
  exit 1
fi
if [ -z "$TOKEN" ]; then
  echo "用法：bash deploy/deploy.sh <ADMIN_TOKEN>"
  exit 1
fi
if [ -z "$PUBLIC_IP" ]; then
  echo "请设置 PUBLIC_IP（服务器公网地址，用于自签名证书 CN/SAN）"
  exit 1
fi
if [ ! -f "$APP_DIR/server.js" ]; then
  echo "请先上传项目到 $APP_DIR（scp -r 本项目 root@<服务器>:/opt/）"
  exit 1
fi

mkdir -p "$APP_DIR/recordings" "$APP_DIR/cert" "$APP_DIR/data" "$APP_DIR/public"
touch "$APP_DIR/data/ledger.jsonl"
[ -s "$APP_DIR/data/sessions.json" ] || printf '{}' > "$APP_DIR/data/sessions.json"

if [ ! -f "$APP_DIR/cert/fullchain.pem" ] || [ ! -f "$APP_DIR/cert/privkey.pem" ]; then
  echo "按确认方案生成自签名证书（浏览器首次访问需手动信任）"
  openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
    -keyout "$APP_DIR/cert/privkey.pem" -out "$APP_DIR/cert/fullchain.pem" \
    -subj "/CN=$PUBLIC_IP" \
    -addext "subjectAltName=IP:$PUBLIC_IP,DNS:localhost" >/dev/null 2>&1
fi

sed "s|<ADMIN_TOKEN>|$TOKEN|" "$APP_DIR/deploy/corpus-collector.service.template" \
  > /etc/systemd/system/corpus-collector.service
sed -i "s|/usr/bin/node|$NODE_BIN|" /etc/systemd/system/corpus-collector.service

systemctl daemon-reload
systemctl enable --now corpus-collector
sleep 2
systemctl status corpus-collector --no-pager || true
curl -k -s "https://127.0.0.1:8443/api/health" || echo "健康检查未通过，请检查 /var/log/corpus-collector.log"
echo "部署完成：HTTPS 本地端口 8443，frpc 将 443 转发至此端口"
