#!/usr/bin/env bash
# Local twin of terraform/loadtest/run.sh: same k6 options and run names, against
# docker-compose.yml in this folder instead of AWS. Runs to completion.
#
#   ./run.sh <name> <profile> <vus_per_agent> <agents> <login_spread_s> <begin_spread_s>
#
# Reseeds (vus_per_agent * agents candidates), samples CPU every 5 s, runs one k6
# container per agent (own IP, own user range, one shared START_AT), waits.
# Env: K6_EXTRA and PLAN_B ("A:3000 B:1500 C:2100") as in run.sh;
#      CLOCK_MULTIPLIER (default 6) recreates the API containers when it changes.
# Results: tests/load/results/local/<name>/, summarise with
#      python tests/load/aws_summary.py tests/load/results/local/<name>
# Unlike AWS, the "host" is the Docker VM, shared by API, Postgres, Redis and k6.
set -euo pipefail
cd "$(dirname "$0")"
export MSYS_NO_PATHCONV=1 # Git Bash would rewrite the container paths below
P=wcl-loadtest
K6_IMAGE=grafana/k6:1.0.0
dc() { docker compose -p $P "$@"; }
win() { (cd "$1" && (pwd -W 2>/dev/null || pwd)); }

name=$1 profile=$2 vus=$3 agents=$4 login=$5 begin=$6
dest=../results/local/$name
mkdir -p "$dest"

if [ -n "${PLAN_B:-}" ]; then
  export COMPOSE_PROFILES=planb
  specs=($PLAN_B); agents=${#specs[@]}; total=0
  for s in "${specs[@]}"; do total=$((total + ${s#*:})); done
else
  specs=(); for _ in $(seq 1 "$agents"); do specs+=("-:$vus"); done; total=$((vus * agents))
fi

dc build api
dc up -d --wait postgres redis
dc run --rm api bun run db:migrate >/dev/null
dc run --rm -e SEED_PARTICIPANTS=$total api bun run src/seed.ts --fresh 2>&1 | tail -4
dc up -d --wait

# Same CSV as the AWS sampler: Docker-VM CPU and memory, then each API container.
# Every container (Postgres, Redis, k6 too) goes to stats-<name>.csv.
pg=$(dc ps -q postgres)
sample() {
  local out=$dest/samples-$name.csv all=$dest/stats-$name.csv u n s i w x y z t id pt pi ts mem
  echo "ts,kind,name,cpu_pct,mem" | tee "$out" > "$all"
  read -r _ u n s i w x y z _ < <(docker exec "$pg" head -1 /proc/stat); pt=$((u+n+s+i+w+x+y+z)); pi=$((i+w))
  while true; do
    sleep 5
    read -r _ u n s i w x y z _ < <(docker exec "$pg" head -1 /proc/stat); t=$((u+n+s+i+w+x+y+z)); id=$((i+w))
    ts=$(date -u +%FT%TZ)
    mem=$(docker exec "$pg" awk '/MemTotal/{t=$2} /MemAvailable/{a=$2} END{print int((t-a)/1024)}' /proc/meminfo)
    echo "$ts,host,all,$(awk -v a=$((t-pt)) -v b=$((id-pi)) 'BEGIN{printf "%.1f", (a-b)*100/a}'),$mem" >> "$out"
    pt=$t; pi=$id
    docker stats --no-stream --format '{{.Name}},{{.CPUPerc}},{{.MemUsage}}' | grep "^$P-" \
      | sed "s/%//; s/^/$ts,container,/; s/ \/ [^,]*$//" | tee -a "$all" | grep ",$P-api" >> "$out" || true
  done
}
sample & sampler=$!
trap 'kill $sampler 2>/dev/null || true' EXIT

start_at=$(( $(date +%s) + login + 90 )) # 90 s for k6 to initialise 5,000 VUs
echo "start=$(date -u +%FT%TZ) start_at=$start_at agents=$agents total=$total" | tee "$dest/run.txt"
ids=() i=0 offset=0
for spec in "${specs[@]}"; do
  b=${spec%%:*} n=${spec#*:}
  bopt="" svc=api
  [ "$b" != "-" ] && bopt="-e BUILDING=$b" && svc=api-$(echo "$b" | tr A-Z a-z)
  docker rm -f "$P-k6-a$i" >/dev/null 2>&1 || true
  ids+=("$(docker run -d --name "$P-k6-a$i" --network ${P}_default --ulimit nofile=1000000:1000000 \
    -v "$(win ..):/scripts:ro" -v "$(win "$dest"):/out" $K6_IMAGE run \
    -e PROFILE=$profile -e VUS=$n -e USER_OFFSET=$offset -e START_AT=$start_at $bopt \
    -e LOGIN_SPREAD_S=$login -e BEGIN_SPREAD_S=$begin -e BASE_URL=http://$svc:4000 ${K6_EXTRA:-} \
    --dns ttl=0,select=random --summary-trend-stats='avg,min,med,max,p(90),p(95),p(99)' \
    --summary-export=/out/$name-a$i.json /scripts/scale.js)")
  i=$((i + 1)) offset=$((offset + n))
done

for j in "${!ids[@]}"; do
  echo "agent $j exit $(docker wait "${ids[$j]}")"
  docker logs "${ids[$j]}" > "$dest/$name-a$j.log" 2>&1
  docker rm "${ids[$j]}" >/dev/null
done
echo "end=$(date -u +%FT%TZ)" >> "$dest/run.txt"
python ../aws_summary.py "$dest" | tee "$dest/summary.md"
