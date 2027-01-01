#!/usr/bin/env bash
# Explicit opt-in, isolated Docker Compose acceptance stack. No live resources.
set -euo pipefail
if [[ "${SONICWAVE_CLOUD_TEST_CONFIRM:-}" != "disposable" ]]; then
  echo "Set SONICWAVE_CLOUD_TEST_CONFIRM=disposable to run the isolated local stack" >&2; exit 2
fi
command -v docker >/dev/null || { echo "Docker is required" >&2; exit 2; }
docker compose version >/dev/null
cd "$(dirname "$0")/.."
project="sw-acceptance-$(date +%s)-$$"
compose=(docker compose -f compose.acceptance.yml -p "$project")
cleanup() {
  local rc=$?
  if [[ "$rc" != 0 ]]; then "${compose[@]}" logs --tail=80 app s3 >&2 || true; fi
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT
"${compose[@]}" build app
"${compose[@]}" up -d --wait --wait-timeout 150 dpg-sonicwave-test redis s3
# Test storage is on the private network; init the private bucket without exposing it.
"${compose[@]}" run --rm --no-deps -T app node --input-type=module - <<'JS'
import {S3Client,CreateBucketCommand,HeadBucketCommand} from '@aws-sdk/client-s3';
const s=new S3Client({region:process.env.AWS_REGION,endpoint:process.env.AWS_ENDPOINT_URL,forcePathStyle:true,credentials:{accessKeyId:process.env.AWS_ACCESS_KEY_ID,secretAccessKey:process.env.AWS_SECRET_ACCESS_KEY},maxAttempts:1});
let ready=false;
for(let i=0;i<45;i++){try{await s.send(new CreateBucketCommand({Bucket:process.env.STORAGE_BUCKET}));ready=true;break;}catch(e){if(e.name==='BucketAlreadyOwnedByYou'){ready=true;break;}await new Promise(r=>setTimeout(r,1000));}}
if(!ready)throw Error('Disposable private storage did not become ready');
await s.send(new HeadBucketCommand({Bucket:process.env.STORAGE_BUCKET}));
JS
"${compose[@]}" up -d --wait --wait-timeout 150 app
"${compose[@]}" exec -T -e SONICWAVE_CLOUD_TEST_URL=http://127.0.0.1:8080 -e SONICWAVE_CLOUD_TEST_CONFIRM=disposable app node scripts/cloud-smoke.mjs

"${compose[@]}" exec -T -e SONICWAVE_PROBE_URL=http://127.0.0.1:8080 -e SONICWAVE_PROBE_CONFIRM=local-readonly app node scripts/release-probe.mjs
