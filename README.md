<div align="center">

# Custom Gestures

**Touchpad gestures that make GNOME feel like it was designed for a laptop.**

Switch windows, tile, maximize, and show the desktop with three fingers, while
GNOME's own four-finger gestures keep working.

![GNOME Shell](https://img.shields.io/badge/GNOME_Shell-49_%7C_50-4A86CF?logo=gnome&logoColor=white)
![Wayland](https://img.shields.io/badge/session-Wayland-FFBC00)
![License](https://img.shields.io/badge/license-GPL--3.0-blue)

</div>

---

## Contents

- [Features](#features)
- [Gestures](#gestures)
- [Requirements](#requirements)
- [Installation](#installation)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Troubleshooting](#troubleshooting)
- [Uninstall](#uninstall)
- [Project layout](#project-layout)
- [Credits & license](#credits--license)

## Features

- **Live window switcher:** swipe three fingers sideways to move through open
  windows. The selected window cross-fades into view above a soft dim, so you
  can see where you'll land before you lift your fingers.
- **One-gesture window management:** maximize, restore, minimize, and tile to
  the left or right half without reaching for the keyboard.
- **Show desktop by pinching:** spread your fingers to clear the screen, then
  pinch to bring the same windows back in their original stacking order.
- **Volume from the top bar:** scroll anywhere on the panel to change the
  output volume, with the same steps, cap, and on-screen display as the
  volume icon.
- **Cancel at any time:** reverse a swipe before lifting your fingers and
  nothing happens.
- **Works alongside GNOME's gestures:** four-finger swipes still switch
  workspaces and open the overview. No shell internals are patched.
- **Everything can be changed:** each gesture can be turned off on its own,
  and sensitivity and hold timing can be adjusted.

## Gestures

| Gesture | Action |
|---|---|
| 3-finger swipe **left / right** | Window switcher with live preview; release to focus |
| 3-finger swipe **up** | Maximize the focused window |
| 3-finger swipe **down** | Restore if maximized or tiled, otherwise minimize |
| **Rest** 3 fingers ~150 ms, then swipe **left / right** | Tile the window to the left / right half |
| 3- or 4-finger **spread** | Show desktop |
| 3- or 4-finger **pinch** | Bring those windows back |
| 4-finger swipe | GNOME default: left/right = workspaces, up/down = overview |
| **Scroll** on the top bar | Change volume (up = louder) |

> [!TIP]
> Every swipe shows a preview of its result before you lift your fingers.
> Move back toward where you started to cancel.

## Requirements

| | |
|---|---|
| **Desktop** | GNOME Shell 49 or 50 |
| **Session** | Wayland |
| **Hardware** | A multi-touch touchpad (libinput) |
| **Tools** | `glib-compile-schemas`, `gnome-extensions` (both ship with GNOME) |

> [!WARNING]
> Turn off **Gesture Improvements** (`gestureImprovements@gestures`) and any
> other extension that handles touchpad gestures, because they will compete
> for the same events. The install script disables Gesture Improvements for
> you.

## Installation

```bash
git clone https://github.com/MohamedYassineAbid/gnome-custom-gestures.git gesture-ext
cd gesture-ext
./install.sh
```

The script will:

1. Copy the extension to `~/.local/share/gnome-shell/extensions/custom-gestures@abid.local`
2. Compile its GSettings schema
3. Disable the Gesture Improvements extension if it's installed
4. Enable the extension

> [!NOTE]
> **First install only:** on Wayland, GNOME Shell only finds new extensions
> at login. Log out, log back in, then run:
>
> ```bash
> gnome-extensions enable custom-gestures@abid.local
> ```

**Updating:** pull the latest changes, run `./install.sh` again, and log out
and back in so GNOME Shell loads the new code.

## Configuration

Open the preferences window:

```bash
gnome-extensions prefs custom-gestures@abid.local
```

You can also open it from the **Extensions** app.

| Setting | Key | Default | Description |
|---|---|---|---|
| Switch windows | `enable-window-switcher` | on | 3-finger left/right opens the window switcher. When off, GNOME's 3-finger workspace swipe takes over. |
| Live window preview | `switcher-live-preview` | on | Shows the selected window itself while switching. |
| Manage the focused window | `enable-window-manipulation` | on | 3-finger up/down and hold-and-swipe. When off, GNOME's 3-finger overview swipe takes over. |
| Show desktop | `enable-show-desktop` | on | Spread to show the desktop, pinch to restore. |
| Pinch fingers | `pinch-finger-mode` | 3 or 4 | `0` = 3 or 4, `1` = only 3, `2` = only 4 |
| Scroll to change volume | `enable-panel-scroll-volume` | on | Scroll on the top bar to change output volume. |
| Sensitivity | `sensitivity` | 1.0 | 0.3 – 3.0. Higher values need less finger travel. |
| Hold time before tiling | `hold-delay` | 150 ms | 50 – 1000 ms. How long to rest three fingers before a swipe tiles. |

Every setting can also be changed from the command line:

```bash
SCHEMA_DIR=~/.local/share/gnome-shell/extensions/custom-gestures@abid.local/schemas
gsettings --schemadir "$SCHEMA_DIR" set org.gnome.shell.extensions.custom-gestures sensitivity 1.4
```

## How it works

The extension connects one handler to the **capture phase** of the stage's
touchpad events. GNOME's built-in swipe trackers listen in the **bubble
phase**, so this handler sees every touchpad event first.

```
touchpad event ──► stage (capture) ──► Custom Gestures
                                         │
                       ours? ───── yes ──┴──► handle, EVENT_STOP
                         │
                         no
                         ▼
                   GNOME swipe trackers (bubble) ──► workspaces / overview
```

- A swipe stays undecided until it has moved past the same 16 px threshold
  GNOME uses. The extension then takes it (switcher or window management) or
  lets it pass to GNOME untouched.
- Disabling a gesture in the preferences makes it pass through, so GNOME's
  default behavior comes back.
- Top-bar scrolling is also caught in the capture phase, ahead of the
  Activities button's workspace-scroll handler. It then calls the volume
  indicator's own scroll handler, so it behaves exactly like scrolling on the
  volume icon.

All of the code is in
[`custom-gestures@abid.local/extension.js`](custom-gestures@abid.local/extension.js).
The constants at the top of that file control thresholds, animation timing,
and the look of the window preview.

## Troubleshooting

**Gestures do nothing after installing.**
Log out and back in (required the first time on Wayland), then check that
the extension is enabled:

```bash
gnome-extensions info custom-gestures@abid.local
```

**Gestures sometimes do two things, or get stuck.**
Another gesture extension is probably installed. Disable it and log out and
back in.

**Tiling starts when I meant to maximize/minimize, or the reverse.**
Change *Hold time before tiling* in the preferences. Increase it if tiling
starts by accident; decrease it if tiling is hard to start.

**Swipes feel too slow or too twitchy.**
Change *Sensitivity*.

**Watch the logs:**

```bash
journalctl -f -o cat /usr/bin/gnome-shell | grep custom-gestures
```

## Uninstall

```bash
gnome-extensions uninstall custom-gestures@abid.local
```

## Project layout

```
.
├── custom-gestures@abid.local/
│   ├── extension.js      # gesture handling, switcher, tiling, show desktop, volume
│   ├── prefs.js          # libadwaita preferences window
│   ├── stylesheet.css
│   ├── metadata.json
│   └── schemas/          # GSettings schema
├── install.sh            # install / update for the current user
└── upstream/             # original gnome-gesture-improvements source (reference only, not tracked)
```

## Credits & license

The ideas come from
[harshadgavali/gnome-gesture-improvements](https://github.com/harshadgavali/gnome-gesture-improvements),
rewritten as a native ES-module extension for GNOME 45+.

Distributed under the **GNU General Public License v3.0**, the same license
as the upstream project.
