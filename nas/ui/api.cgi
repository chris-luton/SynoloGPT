#!/bin/sh
# SynoloGPT: gatekeeper between the browser and the local service.
# 1. Checks the DSM sign-in with DSM's own authenticate.cgi; no sign-in, no access.
# 2. Forwards the request to the service on 127.0.0.1, adding the DSM user name and the
#    service key (read from a file only the package can read, passed to curl as a header
#    file so it never appears on a command line).

PKG=SynoloGPT
VAR=/var/packages/$PKG/var
PORT=8455

reply() {
  printf 'Status: %s\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\r\n%s' "$1" "$2"
  exit 0
}

AUTH=/usr/syno/synoman/webman/modules/authenticate.cgi
DSM_USER=$($AUTH 2>/dev/null)
if [ -z "$DSM_USER" ] && [ -n "$HTTP_X_SYNO_TOKEN" ]; then
  DSM_USER=$(QUERY_STRING="SynoToken=$HTTP_X_SYNO_TOKEN" $AUTH 2>/dev/null)
fi
if [ -z "$DSM_USER" ]; then
  # Diagnostics only (no values): helps tell a missing session from a gateway problem.
  C=no; [ -n "$HTTP_COOKIE" ] && C=yes
  T=no; [ -n "$HTTP_X_SYNO_TOKEN" ] && T=yes
  reply "401 Unauthorized" "{\"error\":\"Sign in to DSM first.\",\"code\":\"dsm_auth\",\"diag\":{\"cookie\":\"$C\",\"token\":\"$T\",\"gateway_user\":\"$(id -un 2>/dev/null)\"}}"
fi
case "$DSM_USER" in *[!A-Za-z0-9._@-]*) reply "400 Bad Request" '{"error":"Unexpected DSM user name."}' ;; esac

HDR="$VAR/cgi-secret.header"
if [ ! -r "$HDR" ]; then
  reply "503 Service Unavailable" "{\"error\":\"The SynoloGPT service isn't running, or this gateway can't read its key. Check the package in Package Center.\",\"code\":\"service\",\"diag\":{\"gateway_user\":\"$(id -un 2>/dev/null)\"}}"
fi

case "$QUERY_STRING" in *[!A-Za-z0-9._~%=\&-]*) reply "400 Bad Request" '{"error":"Bad query."}' ;; esac
P=$(printf '%s' "$QUERY_STRING" | tr '&' '\n' | sed -n 's/^p=//p' | head -n 1 | sed 's/%2[Ff]/\//g')
case "$P" in /api/[a-z]*) ;; *) reply "400 Bad Request" '{"error":"Bad request path."}' ;; esac
case "$P" in *[!a-z/-]*) reply "400 Bad Request" '{"error":"Bad request path."}' ;; esac

if [ "$REQUEST_METHOD" = "POST" ]; then
  LEN=${CONTENT_LENGTH:-0}
  case "$LEN" in ''|*[!0-9]*) LEN=0 ;; esac
  [ "$LEN" -le 400000 ] || reply "413 Payload Too Large" '{"error":"Request too large."}'
  RESP=$(head -c "$LEN" | curl -sS --globoff --max-time 90 -X POST -w '\n%{http_code}' \
    -H "X-SynoloGPT-User: $DSM_USER" -H @"$HDR" -H "Content-Type: application/json" -H "Expect:" \
    --data-binary @- "http://127.0.0.1:$PORT/?$QUERY_STRING" 2>/dev/null)
else
  RESP=$(curl -sS --globoff --max-time 30 -w '\n%{http_code}' \
    -H "X-SynoloGPT-User: $DSM_USER" -H @"$HDR" "http://127.0.0.1:$PORT/?$QUERY_STRING" 2>/dev/null)
fi

CODE=$(printf '%s' "$RESP" | tail -n 1)
BODY=$(printf '%s' "$RESP" | sed '$d')
case "$CODE" in [1-5][0-9][0-9]) ;; *) CODE="" ;; esac
if [ -z "$CODE" ]; then
  reply "502 Bad Gateway" '{"error":"The SynoloGPT service is not responding. Check that it is running in Package Center.","code":"service"}'
fi
reply "$CODE" "$BODY"
