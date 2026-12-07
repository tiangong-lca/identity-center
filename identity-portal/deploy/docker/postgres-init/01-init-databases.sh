#!/bin/bash
set -euo pipefail

: "${POSTGRES_USER:?POSTGRES_USER is required}"
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is required}"
: "${KC_DB_PASSWORD:?KC_DB_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  -v app_db_password="$APP_DB_PASSWORD" \
  -v kc_db_password="$KC_DB_PASSWORD" <<-'EOSQL'
  SELECT format('CREATE USER identity WITH PASSWORD %L', :'app_db_password') \gexec
  CREATE DATABASE identity_platform OWNER identity;
  SELECT format('CREATE USER keycloak WITH PASSWORD %L', :'kc_db_password') \gexec
  CREATE DATABASE keycloak OWNER keycloak;
EOSQL
