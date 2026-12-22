#!/bin/bash
# Double-click to install Claude Teamwork in Antigravity IDE (macOS).
# In the source folder it builds the current code first. Next to a .vsix file it
# installs that file, so Node.js is not needed.
cd "$(dirname "$0")" || exit 1

fail() {
  echo
  echo "NOT INSTALLED: $1"
  exit 1
}

CLI=""
for app in "/Applications/Antigravity IDE.app" "$HOME/Applications/Antigravity IDE.app"; do
  if [ -x "$app/Contents/Resources/app/bin/antigravity-ide" ]; then
    CLI="$app/Contents/Resources/app/bin/antigravity-ide"
    break
  fi
done
[ -n "$CLI" ] || fail "Antigravity IDE was not found in the Applications folder."

VSIX="claude-teamwork.vsix"
if [ -f package.json ]; then
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
  command -v npm >/dev/null || fail "Node.js is needed to build from source: https://nodejs.org"
  if [ ! -d node_modules ]; then
    npm ci || fail "the dependencies could not be downloaded."
  fi
  npm run build || fail "the build failed. See the messages above."
  npm run package:extension || fail "the extension could not be packaged."
  VSIX="release/claude-teamwork.vsix"
fi
[ -f "$VSIX" ] || fail "$VSIX is missing. Keep it next to this installer."

"$CLI" --install-extension "$VSIX" --force || fail "Antigravity IDE refused the extension."
INSTALLED="$("$CLI" --list-extensions 2>/dev/null)"
grep -qx "local.claude-teamwork" <<<"$INSTALLED" || fail "the extension is not in the list."

echo
echo "INSTALLED. In Antigravity IDE press Cmd+Shift+P and run: Developer: Reload Window"
echo "Then click the Claude Teamwork icon in the left bar."
