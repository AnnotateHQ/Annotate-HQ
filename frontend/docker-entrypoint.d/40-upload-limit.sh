#!/bin/sh
# Writes nginx's upload size limit from ANNOTATEHQ_MAX_UPLOAD_GB.
#
# nginx rejects a body over client_max_body_size before it reaches the backend,
# so this has to agree with the backend's own limit or that limit cannot take
# effect. Both read the same variable.
#
# Written to an include file rather than by templating nginx.conf, because
# that file is full of nginx's own $variables ($host,
# $proxy_add_x_forwarded_for), which envsubst would replace with empty
# strings, silently breaking the proxy.
set -e

gb="${ANNOTATEHQ_MAX_UPLOAD_GB:-20}"
case "$gb" in
  '' | *[!0-9]*)
    echo "40-upload-limit: ANNOTATEHQ_MAX_UPLOAD_GB='$gb' is not a whole number, using 20" >&2
    gb=20
    ;;
esac
if [ "$gb" -lt 1 ]; then
  echo "40-upload-limit: ANNOTATEHQ_MAX_UPLOAD_GB must be at least 1, using 20" >&2
  gb=20
fi

echo "client_max_body_size ${gb}G;" > /etc/nginx/upload_limit.conf
echo "40-upload-limit: client_max_body_size ${gb}G"
