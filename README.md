# Custom Gestures (GNOME 49/50, Wayland)

| Gesture | Action |
|---|---|
| 3-finger swipe left/right | Window switcher with a live preview of the selected window; release to focus it |
| 3-finger swipe up | Maximize focused window |
| 3-finger swipe down | Restore (if maximized/tiled), otherwise minimize |
| Rest 3 fingers ~150 ms, then swipe left/right | Tile window to left/right half |
| 3- or 4-finger spread | Show desktop |
| 3- or 4-finger pinch | Bring those windows back |
| 4-finger swipe | GNOME default: left/right = workspaces, up/down = overview |
| Scroll on the top bar | Change volume (up = louder) |

A live preview shows the target before you lift your fingers. Reverse the
swipe before lifting to cancel.

Install/update: `./install.sh`, then log out and back in the first time.
Settings: `gnome-extensions prefs custom-gestures@abid.local`.
Logs: `journalctl -f -o cat /usr/bin/gnome-shell | grep custom-gestures`.
Uninstall: `gnome-extensions uninstall custom-gestures@abid.local`.

`upstream/` is the original gnome-gesture-improvements source, kept for reference only.
