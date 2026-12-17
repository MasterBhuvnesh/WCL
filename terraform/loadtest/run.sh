#!/usr/bin/env bash
# Drive one load-test run on the stack in this folder, entirely over SSM.
#
#   ./run.sh start   <name> <profile> <vus_per_agent> <agents> <login_spread_s> <begin_spread_s>
#   ./run.sh collect <name>
#
# start:   reseeds (vus_per_agent * agents candidates), starts the 5 s CPU sampler
#          on the API host, launches k6 on each agent with its own user range
#          and one shared START_AT, and records the window in .run-<name>.
# collect: stops the sampler, pulls k6 summaries/logs and the sampler CSV from
#          S3 into tests/load/results/aws/<name>/, and saves CloudWatch metrics
#          (1-minute resolution) for the run window.
#
# Env: AWS_PROFILE=wcladmin AWS_REGION=ap-south-1, terraform on PATH or TF=...
#      K6_EXTRA="-e ANSWERS_PER_MIN=3" adds k6 options to every agent.
#      PLAN_B="A:3000 B:1500 C:2100" makes agent i one building (its VUs, and the
#      X-WCL-Building header); vus_per_agent and agents are then ignored.
set -euo pipefail
cd "$(dirname "$0")"
TF=${TF:-terraform}
out() { "$TF" output -raw "$1"; }

API=$(out api_instance_id)
AGENTS=$("$TF" output -json loadgen_instance_ids | python -c 'import json,sys; print(" ".join(json.load(sys.stdin)))')
BUCKET=$(out results_bucket)
ALB=$(out alb_url)
# Plan B building servers, "A=i-.. B=i-.." (empty when Plan B is off)
BHOSTS=$("$TF" output -json building_instance_ids 2>/dev/null | python -c 'import json,sys; print(" ".join(f"{k}={v}" for k, v in json.load(sys.stdin).items()))' 2>/dev/null || true)
HOSTS="$API $(for h in $BHOSTS; do printf "%s " "${h#*=}"; done)"
ssm() { bash ./ssm.sh "$@"; }

cmd=$1
name=$2
dest=../../tests/load/results/aws/$name

if [ "$cmd" = start ]; then
  profile=$3 vus=$4 agents=$5 login=$6 begin=$7
  if [ -n "${PLAN_B:-}" ]; then
    specs=($PLAN_B); agents=${#specs[@]}; total=0
    for s in "${specs[@]}"; do total=$((total + ${s#*:})); done
  else
    specs=(); for _ in $(seq 1 "$agents"); do specs+=("-:$vus"); done; total=$((vus * agents))
  fi
  ssm "$API" "cd /srv/wcl && EXTRA='-e SEED_PARTICIPANTS=$total' ./oneoff.sh bun run src/seed.ts --fresh 2>&1 | tail -4" 900
  ssm "$HOSTS" "pkill -f sample.sh || true; nohup /srv/wcl/sample.sh /srv/wcl/samples-$name.csv >/dev/null 2>&1 &" 60
  start_at=$(( $(date +%s) + login + 90 )) # 90 s for k6 to initialise 5,000 VUs
  i=0 offset=0
  for id in $AGENTS; do
    [ $i -ge "$agents" ] && break
    b=${specs[$i]%%:*} vus=${specs[$i]#*:}
    bopt=""; [ "$b" != "-" ] && bopt="-e BUILDING=$b"
    run="cd /srv/k6 && aws s3 cp s3://$BUCKET/scale.js . --only-show-errors && ulimit -n 1000000 && \
k6 run -e PROFILE=$profile -e VUS=$vus -e USER_OFFSET=$offset -e START_AT=$start_at $bopt \
-e LOGIN_SPREAD_S=$login -e BEGIN_SPREAD_S=$begin -e BASE_URL=$ALB ${K6_EXTRA:-} \
--summary-trend-stats='avg,min,med,max,p(90),p(95),p(99)' --summary-export=$name-a$i.json scale.js > $name-a$i.log 2>&1; \
aws s3 cp $name-a$i.json s3://$BUCKET/$name/ --only-show-errors; aws s3 cp $name-a$i.log s3://$BUCKET/$name/ --only-show-errors"
    ssm "$id" "nohup bash -c \"$run\" >/dev/null 2>&1 & echo launched agent $i" 60
    i=$((i + 1)) offset=$((offset + vus))
  done
  echo "start=$(date -u +%FT%TZ) start_at=$start_at agents=$agents" | tee ".run-$name"
  exit 0
fi

if [ "$cmd" = collect ]; then
  start=$(sed -E 's/.*start=([^ ]+).*/\1/' ".run-$name")
  end=$(date -u +%FT%TZ)
  ssm "$API" "pkill -f sample.sh || true; aws s3 cp /srv/wcl/samples-$name.csv s3://$BUCKET/$name/ --only-show-errors" 120
  for h in $BHOSTS; do
    ssm "${h#*=}" "pkill -f sample.sh || true; aws s3 cp /srv/wcl/samples-$name.csv s3://$BUCKET/$name/samples-$name-${h%%=*}.csv --only-show-errors" 120
  done
  mkdir -p "$dest"
  aws s3 cp "s3://$BUCKET/$name/" "$dest/" --recursive --only-show-errors
  python - "$start" "$end" "$(out rds_identifier)" "$(out redis_group_id)" "$(out alb_arn_suffix)" "$(out target_group_arn_suffix)" "$API" "$AGENTS" "$BHOSTS" > "$dest/cw-query.json" <<'EOF'
import json, sys
start, end, rds, redis, alb, tg, api, agents, bhosts = sys.argv[1:]
q = []
def m(i, ns, metric, dims, stat):
    q.append({"Id": i, "MetricStat": {"Metric": {"Namespace": ns, "MetricName": metric,
        "Dimensions": [{"Name": k, "Value": v} for k, v in dims.items()]}, "Period": 60, "Stat": stat}})
m("ec2_cpu_max", "AWS/EC2", "CPUUtilization", {"InstanceId": api}, "Maximum")
for h in bhosts.split():
    b, iid = h.split("=")
    m(f"ec2_{b.lower()}_cpu_max", "AWS/EC2", "CPUUtilization", {"InstanceId": iid}, "Maximum")
for n, a in enumerate(agents.split()):
    m(f"loadgen{n}_cpu_max", "AWS/EC2", "CPUUtilization", {"InstanceId": a}, "Maximum")
m("rds_cpu_max", "AWS/RDS", "CPUUtilization", {"DBInstanceIdentifier": rds}, "Maximum")
m("rds_conn_max", "AWS/RDS", "DatabaseConnections", {"DBInstanceIdentifier": rds}, "Maximum")
m("rds_wiops_max", "AWS/RDS", "WriteIOPS", {"DBInstanceIdentifier": rds}, "Maximum")
m("rds_riops_max", "AWS/RDS", "ReadIOPS", {"DBInstanceIdentifier": rds}, "Maximum")
m("rds_freemem_min", "AWS/RDS", "FreeableMemory", {"DBInstanceIdentifier": rds}, "Minimum")
for n in ("001", "002"):
    m(f"redis{n}_engine_max", "AWS/ElastiCache", "EngineCPUUtilization", {"CacheClusterId": f"{redis}-{n}"}, "Maximum")
    m(f"redis{n}_cpu_max", "AWS/ElastiCache", "CPUUtilization", {"CacheClusterId": f"{redis}-{n}"}, "Maximum")
for n in ("001", "002"):  # either node can be primary after a failover
    m(f"redis{n}_cmds", "AWS/ElastiCache", "GetTypeCmds", {"CacheClusterId": f"{redis}-{n}"}, "Sum")
    m(f"redis{n}_conn_max", "AWS/ElastiCache", "CurrConnections", {"CacheClusterId": f"{redis}-{n}"}, "Maximum")
m("alb_requests", "AWS/ApplicationELB", "RequestCount", {"LoadBalancer": alb}, "Sum")
m("alb_tgt_p95", "AWS/ApplicationELB", "TargetResponseTime", {"LoadBalancer": alb}, "p95")
m("alb_tgt_p99", "AWS/ApplicationELB", "TargetResponseTime", {"LoadBalancer": alb}, "p99")
m("alb_5xx_tgt", "AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", {"LoadBalancer": alb}, "Sum")
m("alb_5xx_elb", "AWS/ApplicationELB", "HTTPCode_ELB_5XX_Count", {"LoadBalancer": alb}, "Sum")
m("alb_active_conn", "AWS/ApplicationELB", "ActiveConnectionCount", {"LoadBalancer": alb}, "Sum")
m("alb_new_conn", "AWS/ApplicationELB", "NewConnectionCount", {"LoadBalancer": alb}, "Sum")
m("alb_lcu", "AWS/ApplicationELB", "ConsumedLCUs", {"LoadBalancer": alb}, "Sum")
m("tg_unhealthy_max", "AWS/ApplicationELB", "UnHealthyHostCount", {"LoadBalancer": alb, "TargetGroup": tg}, "Maximum")
print(json.dumps({"MetricDataQueries": q, "StartTime": start, "EndTime": end}))
EOF
  aws cloudwatch get-metric-data --cli-input-json "file://$dest/cw-query.json" --output json > "$dest/cloudwatch.json"
  echo "collected into $dest ($start .. $end)"
  ls -la "$dest"
fi
