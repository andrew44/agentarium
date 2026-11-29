#!/bin/sh
# Run an agentarium script with a working Node.js 22.18+, on macOS, Linux and Windows (Git Bash).
#
#   sh scripts/run.sh controller.ts tool_call claude-code
#
# agentarium is TypeScript run by Node.js (22.18+ compiles it by stripping the types; no packages).
# Scripts start through launch.mjs, which keeps each file's compiled JavaScript in
# ~/.agentarium/cache/js so a hook doesn't pay for the compiler on every run. Claude Code runs hooks
# through bash, including on Windows. So: use the Node.js cached in ~/.agentarium/node (written by the
# installer, or by the first successful probe here), else a private copy in ~/.agentarium/runtime, then
# `node` on PATH, keeping the first that really is 22.18 or newer. stdin, stdout and the exit code pass
# straight through (hooks depend on all three). This file only finds Node.js: no logic lives here.

here=$(cd "$(dirname "$0")" && pwd)
script="$1"
shift
launch="$here/launch.mjs"
tk="${AGENTARIUM_HOME:-$HOME/.agentarium}"
cache="$tk/node"
flags="--disable-warning=ExperimentalWarning"   # node:sqlite still says it is experimental on Node 22

# 22.18+ (type stripping on by default, node:sqlite built in)
ok='const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'

if [ -f "$cache" ]; then
    node=$(head -n 1 "$cache" | tr '\\' '/')       # C:\...\node.exe -> C:/.../node.exe
    if [ -n "$node" ] && [ -x "$node" ]; then
        exec "$node" $flags "$launch" "$script" "$@"
    fi
fi

for private in "$tk/runtime/node/bin/node" "$tk/runtime/node/node.exe"; do
    if [ -x "$private" ]; then
        printf '%s\n' "$private" > "$cache" 2>/dev/null
        exec "$private" $flags "$launch" "$script" "$@"
    fi
done

if command -v node >/dev/null 2>&1 && node -e "$ok" </dev/null >/dev/null 2>&1; then
    exe=$(node -p 'process.execPath' </dev/null 2>/dev/null)
    if [ -n "$exe" ]; then
        mkdir -p "$tk" 2>/dev/null && printf '%s\n' "$exe" | tr '\\' '/' > "$cache" 2>/dev/null
    fi
    exec node $flags "$launch" "$script" "$@"
fi

echo "agentarium: Node.js 22.18+ not found. Run the installer to get a private copy:" \
     "curl -fsSL https://raw.githubusercontent.com/andrew44/agentarium/main/install.sh | sh" >&2
exit 0   # never block the assistant because Node.js is missing
