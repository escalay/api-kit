#!/bin/sh
# The API gets only the env it reads, never the platform's whole .env: each key of Env in src/app.ts, and what
# any file under src/ reads of process.env (test/env.test.ts and `kit doctor` hold them in step)
set -e
exec env -i PATH="$PATH" HOME="${HOME:-/root}" ${PORT:+PORT="$PORT"} ${STATE_DIR:+STATE_DIR="$STATE_DIR"} ${DATABASE_FILE:+DATABASE_FILE="$DATABASE_FILE"} \ # runtime:sqlite
exec env -i PATH="$PATH" HOME="${HOME:-/root}" ${PORT:+PORT="$PORT"} ${DATABASE_URL:+DATABASE_URL="$DATABASE_URL"} \ # runtime:postgres
  ${API_KEYS:+API_KEYS="$API_KEYS"} ${OAUTH_SIGNING_KEY:+OAUTH_SIGNING_KEY="$OAUTH_SIGNING_KEY"} ${ACCESS_TEAM:+ACCESS_TEAM="$ACCESS_TEAM"} \
  ${ACCESS_AUD:+ACCESS_AUD="$ACCESS_AUD"} ${PUBLIC_HOST:+PUBLIC_HOST="$PUBLIC_HOST"} ${FEATURES_OFF:+FEATURES_OFF="$FEATURES_OFF"} \
  ${S3_ENDPOINT:+S3_ENDPOINT="$S3_ENDPOINT"} \ # runtime:portable
  ${S3_BUCKET:+S3_BUCKET="$S3_BUCKET"} \ # runtime:portable
  ${S3_ACCESS_KEY_ID:+S3_ACCESS_KEY_ID="$S3_ACCESS_KEY_ID"} \ # runtime:portable
  ${S3_SECRET_ACCESS_KEY:+S3_SECRET_ACCESS_KEY="$S3_SECRET_ACCESS_KEY"} \ # runtime:portable
  ${OBJECT_PREFIX:+OBJECT_PREFIX="$OBJECT_PREFIX"} \ # runtime:portable
  ${S3_REGION:+S3_REGION="$S3_REGION"} \ # runtime:portable
  ${FORGERY_TOKEN:+FORGERY_TOKEN="$FORGERY_TOKEN"} \ # runtime:portable
  ${FORGERY_URL:+FORGERY_URL="$FORGERY_URL"} \ # runtime:portable
  ${OTEL_EXPORTER_OTLP_ENDPOINT:+OTEL_EXPORTER_OTLP_ENDPOINT="$OTEL_EXPORTER_OTLP_ENDPOINT"} \ # runtime:portable
  ${OTEL_AUTHORIZATION:+OTEL_AUTHORIZATION="$OTEL_AUTHORIZATION"} \ # runtime:portable
  ${REVISION:+REVISION="$REVISION"} \ # runtime:portable
  node_modules/.bin/tsx src/server.ts
