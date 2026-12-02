#!/bin/sh
# Runs one test from tests/ inside the k6 container and keeps its summary per profile, so a stress
# run does not overwrite the load run: results/<test>-<profile>.json. Usage: sh run.sh mixed
set -eu

test_name="$1"
exec k6 run --summary-export "results/${test_name}-${PROFILE:-smoke}.json" "tests/${test_name}.ts"
