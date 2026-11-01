#!/usr/bin/env bash
# Install / update the Custom Gestures extension for the current user.
set -euo pipefail
UUID="custom-gestures@abid.local"
SRC="$(cd "$(dirname "$0")" && pwd)/$UUID"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

mkdir -p "$DEST"
cp -r "$SRC"/. "$DEST"/
glib-compile-schemas "$DEST/schemas"

# The old Gesture Improvements extension would fight over the same gestures.
if gnome-extensions list 2>/dev/null | grep -qx 'gestureImprovements@gestures'; then
    gnome-extensions disable gestureImprovements@gestures || true
    echo "Disabled gestureImprovements@gestures (conflicts with this extension)."
fi

# Not needed: this extension declares GNOME 49/50 support.
gsettings reset org.gnome.shell disable-extension-version-validation || true

if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "Installed and enabled $UUID."
else
    echo "Installed to $DEST."
    echo "On Wayland, GNOME only notices new extensions after you log out and back in."
    echo "After logging back in, run:  gnome-extensions enable $UUID"
fi
