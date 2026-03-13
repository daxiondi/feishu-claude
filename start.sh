#!/bin/bash
# Load environment from .zshrc (ANTHROPIC_AUTH_TOKEN, proxy, etc.)
source ~/.zshrc 2>/dev/null || true

cd "$(dirname "$0")"
unset CLAUDECODE
exec node dist/main.js "$@"
