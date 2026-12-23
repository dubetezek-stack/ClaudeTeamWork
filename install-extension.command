#!/bin/bash
# Double-click to install Claude Teamwork in Antigravity IDE (macOS), or in Visual
# Studio Code when Antigravity is not there. To choose VS Code, pass --vscode.
# In the source folder it builds the current code first. Next to a .vsix file it
# installs that file, so Node.js is not needed.
cd "$(dirname "$0")" || exit 1

fail() {
  echo
  echo "NOT INSTALLED: $1"
  exit 1
}

CLI=""
EDITOR_NAME=""
# find_editor <app name> <command inside the app>
find_editor() {
  local folder cli
  for folder in "/Applications" "$HOME/Applications"; do
    cli="$folder/$1.app/Contents/Resources/app/bin/$2"
    if [ -x "$cli" ]; then
      CLI="$cli"
      EDITOR_NAME="$1"
      return 0
    fi
  done
  return 1
}

case "${1:-}" in
  "")
    find_editor "Antigravity IDE" antigravity-ide || find_editor "Visual Studio Code" code ||
      fail "neither Antigravity IDE nor Visual Studio Code was found in the Applications folder."
    ;;
  --vscode)
    find_editor "Visual Studio Code" code ||
      fail "Visual Studio Code was not found in the Applications folder."
    ;;
  *) fail "unknown option $1. The only option is --vscode." ;;
esac
echo "Installing in $EDITOR_NAME."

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

"$CLI" --install-extension "$VSIX" --force || fail "$EDITOR_NAME refused the extension."
INSTALLED="$("$CLI" --list-extensions 2>/dev/null)"
grep -qx "local.claude-teamwork" <<<"$INSTALLED" || fail "the extension is not in the list."

echo
echo "INSTALLED. In $EDITOR_NAME press Cmd+Shift+P and run: Developer: Reload Window"
echo "Then click the Claude Teamwork icon in the left bar."
