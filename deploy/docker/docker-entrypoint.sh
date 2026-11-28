#!/bin/sh
# Fix upload directory permissions, then start the hub as the lanroom user.
set -e

export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

mkdir -p /data/uploads
if [ "$(id -u)" = "0" ]; then
	chown -R lanroom:lanroom /data/uploads /app 2>/dev/null || true
	RUN_USER=lanroom
else
	RUN_USER=""
fi

# Do not pin LANROOM_ADVERTISE_IP here: with host networking the hub scans
# interfaces live, and an IP fixed at startup goes stale after a DHCP change,
# so the connection info would show two addresses.
if [ -n "${LANROOM_ADVERTISE_IP:-}" ]; then
	echo "lanroom: advertise IP ${LANROOM_ADVERTISE_IP}"
fi

if [ -n "$RUN_USER" ] && command -v su-exec >/dev/null; then
	exec su-exec "$RUN_USER" /app/lanroom "$@"
fi
exec /app/lanroom "$@"
