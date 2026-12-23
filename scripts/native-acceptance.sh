#!/usr/bin/env bash
# Disposable native acceptance when Docker is unavailable. Requires independently
# installed PostgreSQL (initdb/pg_ctl), Redis and S3rver 3.x test emulator.
# Uses real PostgreSQL/Redis and HTTP object-storage emulator, NOT cloud S3.
set -euo pipefail
if [[ "${SONICWAVE_CLOUD_TEST_CONFIRM:-}" != disposable ]]; then
  echo "Set SONICWAVE_CLOUD_TEST_CONFIRM=disposable; never use production services" >&2; exit 2
fi
cd "$(dirname "$0")/.."
pg="${SW_POSTGRES_BIN_DIR:-$(dirname "$(command -v pg_ctl || echo /missing/pg_ctl)")}"
redis="${SW_REDIS_SERVER:-redis-server}"
s3="${SW_S3RVER_BIN:-s3rver}"
for bin in "$pg/initdb" "$pg/pg_ctl" "$redis" "$s3" node npm python3 curl ffmpeg; do
 command -v "$bin" >/dev/null || { echo "Missing prerequisite: $bin" >&2; exit 2; }
done
data=$(mktemp -d "${TMPDIR:-/tmp}/sw-accept-XXXXXXXX")
portbase=$(python3 - <<'PY'
import socket
for b in range(24920,29000,4):
 ss=[]
 try:
  for p in range(b,b+4):
   s=socket.socket();s.bind(("127.0.0.1",p));ss.append(s)
  print(b);break
 except OSError:pass
 finally:
  for s in ss:s.close()
else: raise SystemExit("No free acceptance ports")
PY
)
pgport=$portbase; rport=$((portbase+1)); sport=$((portbase+2)); aport=$((portbase+3))
pgdata="$data/pg"
root="$PWD"
cleanup(){
 local rc=$?; set +e
 [[ -z "${app_pid:-}" ]] || { kill "$app_pid" 2>/dev/null; wait "$app_pid" 2>/dev/null; }
 [[ -z "${s3_pid:-}" ]] || { kill "$s3_pid" 2>/dev/null; wait "$s3_pid" 2>/dev/null; }
 [[ -z "${redis_pid:-}" ]] || { kill "$redis_pid" 2>/dev/null; wait "$redis_pid" 2>/dev/null; }
 "$pg/pg_ctl" -D "$pgdata" -m fast stop >/dev/null 2>&1
 if [[ "$rc" != 0 && -f "$data/app.log" ]]; then tail -25 "$data/app.log" >&2; fi
 rm -rf "$data"
 echo "Disposable native acceptance stack removed (exit $rc)"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
"$pg/initdb" -D "$data/pg" -U sonicwave -A trust --no-locale >/dev/null
"$pg/pg_ctl" -D "$data/pg" -l "$data/pg.log" -o "-h 127.0.0.1 -p $pgport -c unix_socket_directories=" start >/dev/null
"$redis" --bind 127.0.0.1 --port "$rport" --dir "$data" --save "" --appendonly no >"$data/redis.log" 2>&1 & redis_pid=$!
mkdir "$data/s3"
"$s3" -d "$data/s3" -a 127.0.0.1 -p "$sport" --configure-bucket sonicwave-acceptance >"$data/s3.log" 2>&1 & s3_pid=$!
# Override inherited cloud configuration; local signed billing fixtures only.
unset MINIMAX_API_KEY STORAGE_PUBLIC_URL
export STRIPE_SECRET_KEY=sk_test_disposable_fixture STRIPE_WEBHOOK_SECRET=whsec_disposable_fixture_not_live STRIPE_PRICE_SW_STARTER_MONTHLY=price_disposable_starter
export ECOSYSTEM_INBOX_FILE="$data/ecosystem-inbox.jsonl" TRUST_PROXY_HOPS=0
export RENDER_GLOBAL_CONCURRENCY=2 RENDER_TIMEOUT_MS=900000
export NODE_ENV=production PORT="$aport" SONICWAVE_BIND_LOOPBACK=1 DATABASE_URL="postgres://sonicwave@127.0.0.1:$pgport/postgres" DATABASE_SSL_MODE=disable REDIS_URL="redis://127.0.0.1:$rport"
export JWT_SECRET=disposable-local-acceptance-never-production CORS_ORIGINS="https://sonicwave-acceptance.example.test" STORAGE_BUCKET=sonicwave-acceptance AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=S3RVER AWS_SECRET_ACCESS_KEY=S3RVER AWS_ENDPOINT_URL="http://127.0.0.1:$sport"
# Test-emulator compatibility only. Does not alter deployed storage policy.
export AWS_REQUEST_CHECKSUM_CALCULATION=WHEN_REQUIRED AWS_RESPONSE_CHECKSUM_VALIDATION=WHEN_REQUIRED
start_app(){
 local appdir="${1:-$root}"
 (cd "$appdir"; exec node dist/server.cjs) >"$data/app.log" 2>&1 & app_pid=$!
 for i in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$aport/health/ready" >/dev/null 2>&1; then break;fi
  kill -0 "$app_pid" 2>/dev/null || exit 1
  sleep 1
 done
 curl -fsS "http://127.0.0.1:$aport/health/ready"; echo
}
stop_app(){ kill "$app_pid";wait "$app_pid";app_pid=""; }
export SONICWAVE_CLOUD_TEST_URL="http://127.0.0.1:$aport"
export SONICWAVE_PROBE_URL="$SONICWAVE_CLOUD_TEST_URL" SONICWAVE_PROBE_CONFIRM=local-readonly
export SONICWAVE_RECOVERY_CONFIRM=native-disposable SONICWAVE_RECOVERY_DIR="$data/recovery"
unset npm_package_version

if [[ -n "${SW_BASELINE_ZIP:-}" ]]; then
 # Verify specific trusted prior artifact and safe archive entries before running.
 python3 - "$SW_BASELINE_ZIP" "$data/baseline" "${SW_BASELINE_SHA256:?set SW_BASELINE_SHA256 to the SHA-256 of the exact prior release archive}" <<'PYBASE'
import hashlib, pathlib, stat, sys, zipfile
archive=pathlib.Path(sys.argv[1]);target=pathlib.Path(sys.argv[2])
assert hashlib.sha256(archive.read_bytes()).hexdigest()==sys.argv[3], "Baseline must be the exact prior release archive"
with zipfile.ZipFile(archive) as z:
 for entry in z.infolist():
  p=pathlib.PurePosixPath(entry.filename)
  assert not p.is_absolute() and ".." not in p.parts and not stat.S_ISLNK(entry.external_attr>>16)
 z.extractall(target)
PYBASE
 ln -s "$root/node_modules" "$data/baseline/node_modules"
 start_app "$data/baseline"
 curl -fsS "$SONICWAVE_CLOUD_TEST_URL/" | node -e 'const a=require("node:assert/strict");let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>a.equal(JSON.parse(s).version,"1.0.7"));'
 npm run test:reliability -- seed
 stop_app
 start_app
 npm run test:release-probe
 npm run test:reliability -- verify-upgrade
 stop_app
 start_app "$data/baseline"
 curl -fsS "$SONICWAVE_CLOUD_TEST_URL/" | node -e 'const a=require("node:assert/strict");let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>a.equal(JSON.parse(s).version,"1.0.7"));'
 npm run test:reliability -- verify-upgrade
 stop_app
 start_app
 npm run test:release-probe
 npm run test:reliability -- verify-upgrade
 echo "PASS: verified L100.7 -> L100.8 -> L100.7 -> L100.8 actual binary upgrade/rollback/re-upgrade against same seeded database"
else
 start_app
 npm run test:release-probe
 npm run test:reliability -- seed
fi
# Let the fixed-window auth/jobs counters expire naturally during a bounded
# read-only exercise before starting the next workflow.
npm run test:reliability -- soak
npm run test:cloud-smoke
NODE_ENV=test SONICWAVE_INTEGRATION_DATABASE_URL="$DATABASE_URL" SONICWAVE_INTEGRATION_REDIS_URL="$REDIS_URL" SONICWAVE_INTEGRATION_REDIS_CONFIRM=disposable npm test
npm run test:reliability -- snapshot
# Confirm an actual storage outage changes readiness without killing liveness.
kill "$s3_pid";wait "$s3_pid" || true;s3_pid=""
sleep 2
node --input-type=module - <<'JS'
import assert from 'node:assert/strict';
const base=process.env.SONICWAVE_CLOUD_TEST_URL;
const ready=await fetch(base+'/health/ready',{signal:AbortSignal.timeout(6000)});assert.equal(ready.status,503);const body=await ready.json();assert.equal(body.checks.storage,'fail');
const live=await fetch(base+'/health/live');assert.equal(live.status,200);
console.log('PASS: actual S3 emulator outage flips readiness to 503; liveness remains 200');
JS
# Quiesce app, stop PostgreSQL before copying its physical data. This verifies
# same-version cold recovery, not an online managed-provider/PITR backup.
stop_app
"$pg/pg_ctl" -D "$pgdata" -m fast stop >/dev/null
cp -a "$pgdata" "$data/pg-restored"
pgdata="$data/pg-restored"
"$pg/pg_ctl" -D "$pgdata" -l "$data/pg-restored.log" -o "-h 127.0.0.1 -p $pgport -c unix_socket_directories=" start >/dev/null
# Replace Redis with a clean test instance; no queued/completed Redis records.
kill "$redis_pid";wait "$redis_pid" || true;redis_pid=""
mkdir "$data/redis-restored"
"$redis" --bind 127.0.0.1 --port "$rport" --dir "$data/redis-restored" --save "" --appendonly no >"$data/redis-restored.log" 2>&1 & redis_pid=$!
mkdir "$data/s3-restored"
export STORAGE_BUCKET=sonicwave-acceptance-restored
"$s3" -d "$data/s3-restored" -a 127.0.0.1 -p "$sport" --configure-bucket "$STORAGE_BUCKET" >"$data/s3-restored.log" 2>&1 & s3_pid=$!
sleep 1
npm run test:reliability -- restore-storage
start_app
npm run test:release-probe
npm run test:reliability -- verify
