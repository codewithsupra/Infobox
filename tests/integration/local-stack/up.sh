#!/usr/bin/env bash
# Starts a local Postgres + PostgREST (the same REST layer Supabase uses) and prints the env vars the suite needs.
# Usage: eval "$(tests/integration/local-stack/up.sh)"   then   npm test
set -euo pipefail
cd "$(dirname "$0")"
JWT_SECRET_PGRST="local-test-stack-jwt-secret-at-least-32-chars"
docker rm -f vibemail-test-pg vibemail-test-rest >/dev/null 2>&1 || true
docker network create vibemail-test-net >/dev/null 2>&1 || true
docker run -d --name vibemail-test-pg --network vibemail-test-net -e POSTGRES_PASSWORD=postgres -p 54329:5432 postgres:15.3-alpine >/dev/null
for _ in $(seq 1 40); do docker exec vibemail-test-pg pg_isready -U postgres >/dev/null 2>&1 && break; sleep 1; done
docker exec -i vibemail-test-pg psql -U postgres -v ON_ERROR_STOP=1 -q < schema.sql >/dev/null
docker run -d --name vibemail-test-rest --network vibemail-test-net -p 54330:3000 \
  -e PGRST_DB_URI="postgres://authenticator:postgres@vibemail-test-pg:5432/postgres" -e PGRST_DB_SCHEMAS=public \
  -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET="$JWT_SECRET_PGRST" -e PGRST_SERVER_PORT=3000 \
  postgrest/postgrest >/dev/null
node proxy.js >/dev/null 2>&1 &
echo $! > .proxy.pid
SERVICE_KEY=$(node -e 'const jwt=require("../../../node_modules/jsonwebtoken");process.stdout.write(jwt.sign({role:"service_role"},process.argv[1],{algorithm:"HS256"}))' "$JWT_SECRET_PGRST")
for _ in $(seq 1 30); do curl -fs -o /dev/null -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" http://127.0.0.1:54321/rest/v1/users?limit=1 && break; sleep 1; done
echo "export SUPABASE_URL=http://127.0.0.1:54321"
echo "export SUPABASE_SERVICE_ROLE_KEY=$SERVICE_KEY"
