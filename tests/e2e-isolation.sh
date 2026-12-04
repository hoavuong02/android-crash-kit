#!/usr/bin/env bash
# End-to-end check of kit.cjs install/uninstall isolation, using two throwaway projects.
# It really installs and removes the firebase and android-skills plugins (local scope). It never installs
# the Maestro CLI (that would run a remote installer against the real HOME).
# then verifies the user-level Claude config is byte-for-byte unchanged in the parts the kit could touch.
# Needs: claude CLI, network. Takes ~1 minute.
set -euo pipefail
KIT="$(cd "$(dirname "$0")/.." && pwd)/scripts/kit.cjs"
WORK="$(mktemp -d /tmp/crash-kit-e2e.XXXX)"
export CRASH_KIT_STATE_DIR="$WORK/state"

snap() {
  python3 - "$1" <<'PY'
import json, os, sys
H = os.path.expanduser('~')
cj = json.load(open(H + '/.claude.json'))
out = {
  'user_mcp': cj.get('mcpServers', {}),
  'installed': sorted(json.load(open(H + '/.claude/plugins/installed_plugins.json'))['plugins'].keys()),
  'known_marketplaces': sorted(json.load(open(H + '/.claude/plugins/known_marketplaces.json')).keys()),
  'settings': json.load(open(H + '/.claude/settings.json')),
  'rc_files': {f: open(H + '/' + f).read() for f in ['.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile'] if os.path.exists(H + '/' + f)},
}
json.dump(out, open(sys.argv[1], 'w'), indent=1, sort_keys=True)
PY
}

snap "$WORK/before.json"
mkdir -p "$WORK/a" "$WORK/b"
(cd "$WORK/a" && git init -q && node "$KIT" install firebase android-skills && node "$KIT" workspace)
(cd "$WORK/b" && git init -q && node "$KIT" install firebase)

node "$KIT" uninstall --project "$WORK/a"
(cd "$WORK/b" && node "$KIT" check --offline --json) | python3 -c "
import json, sys
d = {x['id']: x for x in json.load(sys.stdin)['deps']}
assert d['firebase']['status'] == 'ok', 'project b lost firebase after removing a'
print('ok: project b kept firebase after project a uninstall')"
[ ! -e "$WORK/a/.claude" ] || { echo "FAIL: leftover $WORK/a/.claude"; exit 1; }

node "$KIT" uninstall --all
snap "$WORK/after.json"
diff "$WORK/before.json" "$WORK/after.json" && echo "ok: user config unchanged"
rm -rf "$WORK"
