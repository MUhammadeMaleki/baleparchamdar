#!/bin/sh
set -eu
umask 077
cd /srv/parchamdar
mkdir -p backups
stamp=$(date -u +%Y%m%dT%H%M%SZ)
file="backups/parchamdar-${stamp}.backup"
docker exec parchamdar_db_1 pg_dump -U parchamdar -d parchamdar -Fc > "${file}.tmp"
test -s "${file}.tmp"
mv "${file}.tmp" "$file"
sha256sum "$file" > "${file}.sha256"
