#!/usr/bin/env bash
# Run a shell command on one or more instances through SSM (no SSH), wait,
# and print each instance's output.
#
#   ./ssm.sh "i-abc i-def" 'k6 version' [timeout_seconds]
#
# Uses AWS_PROFILE / AWS_REGION from the environment (wcladmin, ap-south-1).
set -euo pipefail
export PYTHONIOENCODING=utf-8 PYTHONUTF8=1 # remote output may hold non-ASCII (progress spinners)
ids=$1
cmd=$2
timeout=${3:-3600}

input=$(python -c 'import json,sys; print(json.dumps({"InstanceIds": sys.argv[1].split(), "DocumentName": "AWS-RunShellScript", "TimeoutSeconds": 600, "Parameters": {"commands": [sys.argv[2]], "executionTimeout": [sys.argv[3]]}}))' "$ids" "$cmd" "$timeout")
cid=$(aws ssm send-command --cli-input-json "$input" --query Command.CommandId --output text)

for id in $ids; do
  while :; do
    status=$(aws ssm get-command-invocation --command-id "$cid" --instance-id "$id" --query Status --output text 2>/dev/null || echo Pending)
    case $status in Pending|InProgress|Delayed) sleep 5 ;; *) break ;; esac
  done
  echo "=== $id: $status"
  aws ssm get-command-invocation --command-id "$cid" --instance-id "$id" \
    --query '[StandardOutputContent,StandardErrorContent]' --output text | tail -c 20000
done
