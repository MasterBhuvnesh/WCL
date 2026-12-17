#!/usr/bin/env bash
# Load generator bootstrap: k6 from Grafana's apt repository, AWS CLI for the
# script and results bucket, and network limits for 5,000 VUs per machine.
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update
apt-get install -y ca-certificates gnupg curl
export HOME=/root
gpg -k # creates /root/.gnupg; without it the keyserver fetch fails
gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
  --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" > /etc/apt/sources.list.d/k6.list
apt-get update
apt-get install -y k6
snap install aws-cli --classic

cat >> /etc/sysctl.conf <<'EOF'
net.ipv4.ip_local_port_range = 1024 65535
net.ipv4.tcp_tw_reuse = 1
fs.file-max = 1000000
EOF
sysctl -p
mkdir -p /srv/k6
