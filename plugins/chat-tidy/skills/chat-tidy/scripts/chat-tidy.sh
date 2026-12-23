#!/bin/sh
if command -v node >/dev/null 2>&1 &&
   node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' >/dev/null 2>&1
then
  exec node "$(dirname "$0")/chat-tidy.mjs" "$@"
fi
echo 'Please install Node.js 20 or newer to run Chat Tidy.' >&2
exit 1
