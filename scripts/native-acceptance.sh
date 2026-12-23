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
cleanup(){
 local rc=$?; set +e
 [[ -z "${app_pid:-}" ]] || { kill "$app_pid" 2>/dev/null; wait "$app_pid" 2>/dev/null; }
 [[ -z "${s3_pid:-}" ]] || { kill "$s3_pid" 2>/dev/null; wait "$s3_pid" 2>/dev/null; }
 [[ -z "${redis_pid:-}" ]] || { kill "$redis_pid" 2>/dev/null; wait "$redis_pid" 2>/dev/null; }
 "$pg/pg_ctl" -D "$data/pg" -m fast stop >/dev/null 2>&1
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
# Override inherited cloud configuration; no AI/billing provider calls.
unset STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET MINIMAX_API_KEY STORAGE_PUBLIC_URL
export ECOSYSTEM_INBOX_FILE="$data/ecosystem-inbox.jsonl" TRUST_PROXY_HOPS=0
export NODE_ENV=production PORT="$aport" SONICWAVE_BIND_LOOPBACK=1 DATABASE_URL="postgres://sonicwave@127.0.0.1:$pgport/postgres" DATABASE_SSL_MODE=disable REDIS_URL="redis://127.0.0.1:$rport"
export JWT_SECRET=disposable-local-acceptance-never-production CORS_ORIGINS="https://sonicwave-acceptance.example.test" STORAGE_BUCKET=sonicwave-acceptance AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=S3RVER AWS_SECRET_ACCESS_KEY=S3RVER AWS_ENDPOINT_URL="http://127.0.0.1:$sport"
# Test-emulator compatibility only. Does not alter deployed storage policy.
export AWS_REQUEST_CHECKSUM_CALCULATION=WHEN_REQUIRED AWS_RESPONSE_CHECKSUM_VALIDATION=WHEN_REQUIRED
node dist/server.cjs >"$data/app.log" 2>&1 & app_pid=$!
for i in $(seq 1 60); do
 if curl -fsS "http://127.0.0.1:$aport/health/ready" >/dev/null 2>&1; then break; fi
 kill -0 "$app_pid" 2>/dev/null || exit 1
 sleep 1
done
curl -fsS "http://127.0.0.1:$aport/health/ready"; echo
SONICWAVE_CLOUD_TEST_URL="http://127.0.0.1:$aport" npm run test:cloud-smoke
NODE_ENV=test SONICWAVE_INTEGRATION_DATABASE_URL="$DATABASE_URL" SONICWAVE_INTEGRATION_REDIS_URL="$REDIS_URL" SONICWAVE_INTEGRATION_REDIS_CONFIRM=disposable npm test
