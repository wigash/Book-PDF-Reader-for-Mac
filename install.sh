#!/bin/bash
# Builds Folio.app in ~/Applications so you can open Folio from Launchpad, Spotlight or the Dock.
#
#   ./install.sh                    build (or update) the app and open it
#   ./install.sh --start-at-login   also keep the Folio server running whenever you're logged in
#   ./install.sh --no-open          build without opening
#   ./install.sh --uninstall        remove the app and the login item (your library is kept)
#
# The app is self-contained: after installing you can delete this folder.

set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APPS="$HOME/Applications"
APP="$APPS/Folio.app"
AGENT_LABEL="local.folio.server"
AGENT="$HOME/Library/LaunchAgents/$AGENT_LABEL.plist"
LIBRARY="$HOME/Library/Application Support/Folio"
LOG="$HOME/Library/Logs/Folio.log"
VERSION="$(sed -n 's/^VERSION = "\(.*\)"/\1/p' "$SRC/server.py")"

open_after=1
login=0
uninstall=0
for arg in "$@"; do
  case "$arg" in
    --start-at-login|--login) login=1 ;;
    --no-open) open_after=0 ;;
    --uninstall) uninstall=1 ;;
    -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

if [ "$(uname)" != "Darwin" ]; then
  echo "install.sh builds a macOS app. On this system, run:  python3 server.py --open" >&2
  exit 1
fi

step() { printf '\033[1m%s\033[0m\n' "$*"; }

stop_running_server() {
  FOLIO_DATA="$LIBRARY" bash "$SRC/bin/folio" stop >/dev/null 2>&1 || true
  if [ -f "$AGENT" ]; then
    launchctl bootout "gui/$(id -u)/$AGENT_LABEL" >/dev/null 2>&1 || launchctl unload "$AGENT" >/dev/null 2>&1 || true
  fi
}

if [ "$uninstall" = 1 ]; then
  step "Removing Folio"
  stop_running_server
  rm -f "$AGENT"
  rm -rf "$APP"
  echo "Removed $APP and the login item."
  echo "Your books and reading positions are still in: $LIBRARY"
  echo "Delete that folder yourself if you don't want them any more."
  exit 0
fi

step "Checking for Python 3.9 or newer"
if ! PYTHON="$(bash "$SRC/bin/folio" python 2>/dev/null)"; then
  echo "Folio needs Python 3.9 or newer, and this Mac doesn't have it yet." >&2
  echo "Install Apple's Command Line Tools (a dialog will open), then run ./install.sh again:" >&2
  echo "    xcode-select --install" >&2
  /usr/bin/xcode-select --install >/dev/null 2>&1 || true
  exit 1
fi
echo "Using $PYTHON ($("$PYTHON" --version 2>&1))"

step "Building Folio.app"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/folio-build.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

cat > "$WORK/main.applescript" <<'OSA'
on run
	set launcher to (POSIX path of (path to me)) & "Contents/Resources/folio/bin/folio"
	try
		do shell script quoted form of launcher
	on error errMessage number errNumber
		if errNumber is 3 then
			set reply to display alert "Folio needs Python 3" message errMessage as critical buttons {"Not Now", "Install Tools"} default button "Install Tools"
			if button returned of reply is "Install Tools" then do shell script "/usr/bin/xcode-select --install >/dev/null 2>&1 &"
		else
			display alert "Folio couldn't start" message errMessage as critical
		end if
	end try
end run
OSA

/usr/bin/osacompile -o "$WORK/Folio.app" "$WORK/main.applescript"

RES="$WORK/Folio.app/Contents/Resources"
mkdir -p "$RES/folio"
cp -X "$SRC/server.py" "$RES/folio/server.py"
cp -RX "$SRC/static" "$RES/folio/static"
cp -RX "$SRC/bin" "$RES/folio/bin"
chmod +x "$RES/folio/bin/folio"
cp -X "$SRC/assets/Folio.icns" "$RES/applet.icns"
rm -f "$RES/Assets.car"  # newer osacompile ships a default icon here; ours is applet.icns

PLIST="$WORK/Folio.app/Contents/Info.plist"
plist_set() { /usr/bin/plutil -replace "$1" -string "$2" "$PLIST"; }
/usr/bin/plutil -remove CFBundleIconName "$PLIST" >/dev/null 2>&1 || true
plist_set CFBundleName "Folio"
plist_set CFBundleDisplayName "Folio"
plist_set CFBundleIdentifier "local.folio.app"
plist_set CFBundleShortVersionString "$VERSION"
plist_set CFBundleVersion "$VERSION"
plist_set CFBundleIconFile "applet"
plist_set LSApplicationCategoryType "public.app-category.books"
plist_set NSHumanReadableCopyright "Your local PDF bookshelf"

# Locally built apps aren't quarantined, but files copied from a downloaded zip can carry the flag.
xattr -dr com.apple.quarantine "$WORK/Folio.app" 2>/dev/null || true
# Re-sign (ad hoc) because we changed the bundle after osacompile signed it.
/usr/bin/codesign --force --deep --sign - "$WORK/Folio.app" >/dev/null 2>&1 \
  || echo "Note: couldn't re-sign the app; it should still open, but if macOS refuses, right-click it and choose Open."

step "Installing to $APP"
had_agent=0
[ -f "$AGENT" ] && had_agent=1
stop_running_server
mkdir -p "$APPS"
rm -rf "$APP"
mv "$WORK/Folio.app" "$APP"
touch "$APP"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
[ -x "$LSREGISTER" ] && "$LSREGISTER" -f "$APP" >/dev/null 2>&1 || true

if [ "$login" = 1 ] || [ "$had_agent" = 1 ]; then
  step "Starting Folio at login"
  xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
  mkdir -p "$(dirname "$AGENT")" "$(dirname "$LOG")"
  cat > "$AGENT" <<PLISTXML
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AGENT_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$PYTHON")</string>
    <string>$(xml "$APP/Contents/Resources/folio/server.py")</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOG")</string>
</dict>
</plist>
PLISTXML
  launchctl bootstrap "gui/$(id -u)" "$AGENT" 2>/dev/null || launchctl load -w "$AGENT" 2>/dev/null || true
  sleep 1  # let the login item's server come up before the app looks for it
  echo "The Folio server now starts when you log in (macOS may show a 'Background Items Added' notice)."
  echo "To turn that off later: ./install.sh --uninstall, then ./install.sh"
fi

echo
echo "Folio $VERSION is installed in $APP"
echo "Your library lives in: $LIBRARY"
if [ "$open_after" = 1 ]; then
  open "$APP"
fi
