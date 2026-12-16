#!/usr/bin/env bash
# Probe the server without starting a database session. The bootstrap role
# becomes NOLOGIN during maintenance and can remain fenced after rollback.
set -eu
mapfile -t pm < "${PGDATA:?}/postmaster.pid"
port=${PGPORT:-5432}
# PostgreSQL 16 postmaster.pid lines 4/6/8: port, listen address, padded state.
# The entrypoint's temporary socket-only server must not pass this check.
[[ ${pm[3]} == "$port" && -n ${pm[5]} && ${pm[7]} =~ ^ready[[:blank:]]*$ ]]
# Require a PostgreSQL response, not just an open TCP port. SSLRequest (length 8,
# code 80877103) precedes StartupMessage and contains no role, database or password.
exec 3<>"/dev/tcp/127.0.0.1/$port"
printf '\x00\x00\x00\x08\x04\xd2\x16\x2f' >&3
read -r -N 1 -t 2 reply <&3
[[ $reply == S || $reply == N ]]
