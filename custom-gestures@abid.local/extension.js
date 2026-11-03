// Custom Gestures — touchpad gestures for GNOME Shell 49/50 (Wayland).
//
// Based on ideas from harshadgavali/gnome-gesture-improvements (GPL-3.0),
// rewritten as a native ES module extension for GNOME 45+ module loading.
//
// Design: one handler on the stage *capture* phase sees every touchpad event
// before GNOME's own swipe trackers (which listen in the bubble phase). We only
// claim the gestures we implement and return EVENT_STOP for them; everything
// else propagates untouched. That is why 4-finger swipes keep working as
// GNOME's native workspace / overview gestures without patching shell internals.
//
//   3-finger swipe left/right ............ window switcher with live preview
//   3-finger swipe up .................... maximize focused window
//   3-finger swipe down .................. restore (if maximized/tiled) or minimize
//   3-finger hold, then swipe left/right . tile window to left/right half
//   3/4-finger spread .................... show desktop
//   3/4-finger pinch ..................... bring windows back
//   4-finger swipe ....................... GNOME default (workspaces / overview)
//   scroll on the top bar ................ change output volume

import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {WindowSwitcherPopup} from 'resource:///org/gnome/shell/ui/altTab.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// Same value GNOME's own TouchpadSwipeGesture uses. Must not be larger, or the
// native tracker would claim the swipe before we decide.
const DRAG_THRESHOLD = 16;
// Touchpad distance (unaccelerated units) per window step in the switcher.
const SWITCHER_STEP = 48;
// Distance needed before a window-manipulation target is armed.
const MANIP_COMMIT = 70;
// How long after a hold is cancelled a swipe still counts as "hold + swipe".
const HOLD_TO_SWIPE_WINDOW_MS = 150;
// log2(pinch scale) needed to commit show-desktop / restore (≈ 1.35x).
const PINCH_COMMIT = 0.43;
const PREVIEW_ANIMATION_MS = 150;
// Window switcher live preview ("peek"): the selected window is shown in place,
// above a soft dim, and cross-fades as the selection moves.
const PEEK_FADE_MS = 220;
const PEEK_HANDOFF_MS = 260;
const PEEK_SCALE = 0.965;
const PEEK_DIM_OPACITY = 110; // 0-255 black over the other windows
// Fraction of a step you must move past a boundary before the selection
// changes; stops the highlight flickering when fingers hover near a boundary.
const SWITCHER_HYSTERESIS = 0.3;
// Tolerance when checking whether a window is still where we tiled it
// (clients may round sizes to their own increments).
const RECT_TOLERANCE = 12;

const SwipeState = {
    NONE: 0, // waiting for a BEGIN
    PENDING: 1, // accumulating until DRAG_THRESHOLD
    SWITCHER: 2, // driving the window switcher
    MANIPULATE: 3, // maximize / minimize / tile the focused window
    IGNORED: 4, // not ours — let GNOME handle it
};

const PinchState = {
    NONE: 0,
    HANDLING: 1,
    IGNORED: 2,
};

const PinchMode = {
    BOTH: 0,
    THREE: 1,
    FOUR: 2,
};

function rectsClose(a, b) {
    return Math.abs(a.x - b.x) <= RECT_TOLERANCE &&
        Math.abs(a.y - b.y) <= RECT_TOLERANCE &&
        Math.abs(a.width - b.width) <= RECT_TOLERANCE &&
        Math.abs(a.height - b.height) <= RECT_TOLERANCE;
}

function copyRect(r) {
    return {x: r.x, y: r.y, width: r.width, height: r.height};
}

function isWindowAlive(win) {
    try {
        return !!win && !!win.get_compositor_private();
    } catch {
        return false;
    }
}

export default class CustomGesturesExtension extends Extension {
    enable() {
        this._settings = this.getSettings();

        this._swipeState = SwipeState.NONE;
        this._pinchState = PinchState.NONE;
        this._holdBeginTime = 0;
        this._holdCancelTime = 0;
        this._holdFingers = 0;

        this._popup = null;
        this._manip = null;
        this._preview = null;
        this._pinch = null;
        this._peek = null;
        this._peekTimeouts = new Set();
        this._fadingPeeks = new Set();

        // Windows we tiled: win -> {before, tiled}
        this._tiled = new Map();
        // Windows minimized by "show desktop", in stacking order (bottom→top).
        this._desktopWindows = [];

        global.stage.connectObject(
            'captured-event::touchpad', this._onEvent.bind(this), this);

        // Capture phase: the Activities button (workspace dots) has its own
        // scroll handler that switches workspaces and stops the event, so a
        // bubble-phase handler would never see scrolls over it.
        Main.panel.connectObject(
            'captured-event', this._onPanelScroll.bind(this), this);
    }

    disable() {
        global.stage.disconnectObject(this);
        Main.panel.disconnectObject(this);

        this._abortSwitcher();
        this._endManipulation(false);
        this._abortPinch();
        this._destroyAllPeeks();

        this._preview?.destroy();
        this._preview = null;

        this._tiled = null;
        this._desktopWindows = null;
        this._settings = null;
    }

    // ---------------------------------------------------------------------
    // Top bar scroll → volume
    // ---------------------------------------------------------------------

    _onPanelScroll(actor, event) {
        if (event.type() !== Clutter.EventType.SCROLL)
            return Clutter.EVENT_PROPAGATE;
        if (!this._settings.get_boolean('enable-panel-scroll-volume'))
            return Clutter.EVENT_PROPAGATE;

        // Reuse the sound indicator's own handler so steps, the 100% cap,
        // "allow above 100%" and the OSD all match the volume icon exactly.
        const indicator = Main.panel.statusArea.quickSettings?._volumeOutput;
        if (!indicator?._output || typeof indicator._handleScrollEvent !== 'function')
            return Clutter.EVENT_PROPAGATE;

        // Touchpads (and hi-res wheels) produce smooth scroll events plus
        // pointer-emulated discrete copies. The volume handler only acts on
        // the real ones and propagates the copies, but the Activities
        // button's workspace scroll acts *only* on discrete events, so the
        // copies must be swallowed here or the workspace still changes.
        if (event.get_flags() & Clutter.EventFlags.FLAG_POINTER_EMULATED)
            return Clutter.EVENT_STOP;

        indicator._handleScrollEvent(indicator._output, event);
        return Clutter.EVENT_STOP;
    }

    // ---------------------------------------------------------------------
    // Event routing
    // ---------------------------------------------------------------------

    _onEvent(_actor, event) {
        try {
            switch (event.type()) {
            case Clutter.EventType.TOUCHPAD_HOLD:
                this._onHold(event);
                return Clutter.EVENT_PROPAGATE;
            case Clutter.EventType.TOUCHPAD_SWIPE:
                return this._onSwipe(event);
            case Clutter.EventType.TOUCHPAD_PINCH:
                return this._onPinch(event);
            default:
                return Clutter.EVENT_PROPAGATE;
            }
        } catch (e) {
            // Never let an exception leave the shell with a stuck popup/preview.
            console.error(`[custom-gestures] ${e}\n${e.stack}`);
            this._abortSwitcher();
            this._endManipulation(false);
            this._abortPinch();
            this._swipeState = SwipeState.IGNORED;
            this._pinchState = PinchState.IGNORED;
            return Clutter.EVENT_PROPAGATE;
        }
    }

    _onHold(event) {
        switch (event.get_gesture_phase()) {
        case Clutter.TouchpadGesturePhase.BEGIN:
            this._holdBeginTime = event.get_time();
            this._holdCancelTime = 0;
            this._holdFingers = event.get_touchpad_gesture_finger_count();
            break;
        case Clutter.TouchpadGesturePhase.CANCEL:
            // libinput cancels a hold when the fingers start moving.
            this._holdCancelTime = event.get_time();
            break;
        case Clutter.TouchpadGesturePhase.END:
            // Fingers lifted without moving: not a hold-and-swipe.
            this._holdBeginTime = 0;
            this._holdCancelTime = 0;
            break;
        }
    }

    _wasHoldBeforeSwipe(swipeTime, fingers) {
        if (!this._holdCancelTime || this._holdFingers !== fingers)
            return false;
        const held = this._holdCancelTime - this._holdBeginTime;
        const gap = swipeTime - this._holdCancelTime;
        return held >= this._settings.get_uint('hold-delay') &&
            gap >= 0 && gap <= HOLD_TO_SWIPE_WINDOW_MS;
    }

    // ---------------------------------------------------------------------
    // Swipes
    // ---------------------------------------------------------------------

    _onSwipe(event) {
        const phase = event.get_gesture_phase();
        const fingers = event.get_touchpad_gesture_finger_count();

        if (phase === Clutter.TouchpadGesturePhase.BEGIN) {
            // A new gesture: clean up anything left from a gesture whose END
            // we never saw (e.g. delivered elsewhere during a grab).
            this._abortSwitcher();
            this._endManipulation(false);

            this._swipeState = SwipeState.NONE;
            this._swipeBeginTime = event.get_time();
            this._isHoldSwipe = this._wasHoldBeforeSwipe(this._swipeBeginTime, fingers);
            this._holdCancelTime = 0;
            this._cumX = 0;
            this._cumY = 0;

            // We only ever take 3-finger swipes, and only on the desktop.
            if (fingers !== 3 || Main.actionMode !== Shell.ActionMode.NORMAL) {
                this._swipeState = SwipeState.IGNORED;
                return Clutter.EVENT_PROPAGATE;
            }
            this._swipeState = SwipeState.PENDING;
        }

        if (this._swipeState === SwipeState.NONE ||
            this._swipeState === SwipeState.IGNORED)
            return Clutter.EVENT_PROPAGATE;

        const isEnd = phase === Clutter.TouchpadGesturePhase.END ||
            phase === Clutter.TouchpadGesturePhase.CANCEL;
        const [dx, dy] = event.get_gesture_motion_delta_unaccelerated();

        if (this._swipeState === SwipeState.PENDING) {
            if (isEnd) {
                this._swipeState = SwipeState.NONE;
                return Clutter.EVENT_PROPAGATE;
            }

            this._cumX += dx;
            this._cumY += dy;
            if (Math.hypot(this._cumX, this._cumY) < DRAG_THRESHOLD)
                return Clutter.EVENT_PROPAGATE;

            const horizontal = Math.abs(this._cumX) > Math.abs(this._cumY);
            if (!this._claimSwipe(horizontal, event)) {
                this._swipeState = SwipeState.IGNORED;
                return Clutter.EVENT_PROPAGATE;
            }
            // Fall through so the threshold-crossing motion is applied too.
        }

        const speed = this._settings.get_double('sensitivity');

        if (this._swipeState === SwipeState.SWITCHER) {
            if (isEnd)
                this._endSwitcher(phase === Clutter.TouchpadGesturePhase.END);
            else
                this._updateSwitcher(dx * speed);
        } else if (this._swipeState === SwipeState.MANIPULATE) {
            if (isEnd)
                this._endManipulation(phase === Clutter.TouchpadGesturePhase.END);
            else
                this._updateManipulation(dx * speed, dy * speed);
        }

        if (isEnd)
            this._swipeState = SwipeState.NONE;

        return Clutter.EVENT_STOP;
    }

    _claimSwipe(horizontal, _event) {
        const manipEnabled = this._settings.get_boolean('enable-window-manipulation');

        if (this._isHoldSwipe && manipEnabled && this._beginManipulation()) {
            this._swipeState = SwipeState.MANIPULATE;
            return true;
        }

        if (horizontal) {
            if (this._settings.get_boolean('enable-window-switcher') &&
                this._beginSwitcher()) {
                this._swipeState = SwipeState.SWITCHER;
                return true;
            }
            return false;
        }

        if (manipEnabled && this._beginManipulation()) {
            this._swipeState = SwipeState.MANIPULATE;
            return true;
        }
        // No focused window → let GNOME's 3-finger overview gesture run.
        return false;
    }

    // ----- window switcher ------------------------------------------------

    _beginSwitcher() {
        const popup = new WindowSwitcherPopup();
        if (popup._items.length < 2) {
            // Nothing to switch to; let GNOME use the gesture instead.
            popup.destroy();
            return false;
        }

        // The popup normally finishes after 1.5 s without modifier keys held;
        // with a gesture there are never modifiers, so disable that timer.
        popup._resetNoModsTimeout = () => {};

        if (!popup.show(false, 'switch-windows', 0)) {
            popup.destroy();
            return false;
        }
        // The gesture drives selection; don't keep a keyboard/pointer grab.
        popup._popModal();

        popup.connectObject('destroy', () => {
            if (this._popup === popup)
                this._popup = null;
        }, this);

        this._popup = popup;
        this._switcherStart = popup._selectedIndex;
        this._switcherSteps = 0;
        this._switcherAcc = 0;

        if (this._settings.get_boolean('switcher-live-preview'))
            this._beginPeek(popup);
        return true;
    }

    _updateSwitcher(dx) {
        const popup = this._popup;
        if (!popup)
            return;

        const n = popup._items.length;
        if (n === 0)
            return;

        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        // Clamp so overshooting past the first/last window doesn't have to be
        // "unwound" before swiping back registers.
        const minAcc = -(this._switcherStart + 0.5) * SWITCHER_STEP;
        const maxAcc = (n - 1 - this._switcherStart + 0.5) * SWITCHER_STEP;
        this._switcherAcc = Math.clamp(this._switcherAcc + (rtl ? -dx : dx), minAcc, maxAcc);

        // Continuous position in steps, with hysteresis around each boundary.
        const pos = this._switcherAcc / SWITCHER_STEP;
        let steps = this._switcherSteps;
        while (pos >= steps + 0.5 + SWITCHER_HYSTERESIS)
            steps++;
        while (pos <= steps - 0.5 - SWITCHER_HYSTERESIS)
            steps--;
        this._switcherSteps = steps;

        const index = Math.clamp(this._switcherStart + steps, 0, n - 1);
        if (index !== popup._selectedIndex) {
            popup._select(index);
            this._peekSelect(popup._items[index]?.window);
        }
    }

    _endSwitcher(commit) {
        const popup = this._popup;
        this._popup = null;
        if (!popup)
            return;
        popup.disconnectObject(this);

        const item = popup._items[popup._selectedIndex];
        const win = commit && isWindowAlive(item?.window) ? item.window : null;
        if (win)
            Main.activateWindow(win, global.get_current_time());

        // The window is now really on top, exactly where its preview is, so
        // fading the preview out reveals it seamlessly.
        this._endPeek(!!win);
        popup.fadeAndDestroy();
    }

    _abortSwitcher() {
        const popup = this._popup;
        this._popup = null;
        this._destroyPeek();
        if (!popup)
            return;
        popup.disconnectObject(this);
        popup.destroy();
    }

    // ----- live preview while switching ----------------------------------

    _beginPeek(popup) {
        this._destroyPeek();

        const layer = new Clutter.Actor({
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
            reactive: false,
        });
        const dim = new Clutter.Actor({
            background_color: new Cogl.Color({red: 0, green: 0, blue: 0, alpha: 255}),
            width: global.stage.width,
            height: global.stage.height,
            opacity: 0,
        });
        layer.add_child(dim);

        // Below the switcher popup, above the windows and panel.
        Main.layoutManager.uiGroup.insert_child_below(layer, popup);

        dim.ease({
            opacity: PEEK_DIM_OPACITY,
            duration: PEEK_FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        this._peek = {layer, dim, clone: null, win: null};
        this._peekSelect(popup._items[popup._selectedIndex]?.window);
    }

    _peekSelect(win) {
        const peek = this._peek;
        if (!peek || win === peek.win)
            return;

        // Fade the previous preview out (slightly shrinking) …
        const old = peek.clone;
        if (old) {
            old.remove_all_transitions();
            old.ease({
                opacity: 0,
                scale_x: PEEK_SCALE,
                scale_y: PEEK_SCALE,
                duration: PEEK_FADE_MS,
                mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onStopped: () => old.destroy(),
            });
        }
        peek.clone = null;
        peek.win = win;

        const actor = isWindowAlive(win) ? win.get_compositor_private() : null;
        if (!actor)
            return;

        // … and the new one in, growing into its real position.
        const clone = new Clutter.Clone({
            source: actor,
            x: actor.x,
            y: actor.y,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            scale_x: PEEK_SCALE,
            scale_y: PEEK_SCALE,
            opacity: 0,
        });
        peek.layer.add_child(clone);
        clone.ease({
            opacity: 255,
            scale_x: 1,
            scale_y: 1,
            duration: PEEK_FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        peek.clone = clone;
    }

    _endPeek(activated) {
        const peek = this._peek;
        this._peek = null;
        if (!peek)
            return;

        const {layer, dim, clone} = peek;
        const mode = Clutter.AnimationMode.EASE_OUT_CUBIC;
        dim.remove_all_transitions();
        dim.ease({opacity: 0, duration: PEEK_HANDOFF_MS, mode});

        if (clone) {
            clone.remove_all_transitions();
            // When the window was activated it already sits under the clone at
            // full size: settle the clone to 1:1 and dissolve into it.
            clone.ease({
                opacity: 0,
                scale_x: activated ? 1 : PEEK_SCALE,
                scale_y: activated ? 1 : PEEK_SCALE,
                duration: PEEK_HANDOFF_MS,
                mode,
            });
        }
        // Clean up once the fade is done (tracked so disable() can cancel it).
        this._fadingPeeks.add(layer);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PEEK_HANDOFF_MS + 50, () => {
            this._peekTimeouts.delete(id);
            this._fadingPeeks.delete(layer);
            layer.destroy();
            return GLib.SOURCE_REMOVE;
        });
        this._peekTimeouts.add(id);
    }

    _destroyPeek() {
        this._peek?.layer.destroy();
        this._peek = null;
    }

    _destroyAllPeeks() {
        this._destroyPeek();
        for (const id of this._peekTimeouts)
            GLib.source_remove(id);
        this._peekTimeouts.clear();
        for (const layer of this._fadingPeeks)
            layer.destroy();
        this._fadingPeeks.clear();
    }

    // ----- maximize / minimize / tile ------------------------------------

    _targetWindow() {
        const win = global.display.focus_window;
        if (!win || win.get_window_type() !== Meta.WindowType.NORMAL)
            return null;
        // Skip desktop-icon helpers such as Ubuntu's DING.
        if (win.is_skip_taskbar())
            return null;
        if (win.get_workspace() !== global.workspace_manager.get_active_workspace() &&
            !win.is_on_all_workspaces())
            return null;
        return win;
    }

    _beginManipulation() {
        const win = this._targetWindow();
        if (!win)
            return false;

        // Forget tiled windows that have since been closed.
        for (const w of [...this._tiled.keys()]) {
            if (!isWindowAlive(w))
                this._tiled.delete(w);
        }

        this._manip = {
            win,
            x: 0,
            y: 0,
            target: null,
            frame: copyRect(win.get_frame_rect()),
            workArea: copyRect(win.get_work_area_current_monitor()),
        };
        win.connectObject('unmanaged', () => this._endManipulation(false), this);
        return true;
    }

    _updateManipulation(dx, dy) {
        const m = this._manip;
        if (!m)
            return;
        m.x += dx;
        m.y += dy;

        let target = null;
        if (Math.max(Math.abs(m.x), Math.abs(m.y)) >= MANIP_COMMIT) {
            if (Math.abs(m.y) >= Math.abs(m.x))
                target = m.y < 0 ? 'maximize' : this._downAction(m.win);
            else
                target = m.x < 0 ? 'tile-left' : 'tile-right';
        }

        if (target !== m.target) {
            m.target = target;
            this._showPreview(m, target);
        }
    }

    _downAction(win) {
        if (win.is_maximized() || win.is_fullscreen() || this._isStillTiled(win))
            return 'restore';
        return win.can_minimize() ? 'minimize' : null;
    }

    _isStillTiled(win) {
        const info = this._tiled.get(win);
        if (!info)
            return false;
        if (rectsClose(win.get_frame_rect(), info.tiled))
            return true;
        // User moved it since; forget our record.
        this._tiled.delete(win);
        return false;
    }

    _targetRect(m, target) {
        const wa = m.workArea;
        const half = Math.floor(wa.width / 2);
        switch (target) {
        case 'maximize':
            return wa;
        case 'tile-left':
            return {x: wa.x, y: wa.y, width: half, height: wa.height};
        case 'tile-right':
            return {x: wa.x + half, y: wa.y, width: wa.width - half, height: wa.height};
        case 'restore':
            return this._restoreRect(m.win, wa);
        case 'minimize':
            return {
                x: m.frame.x + m.frame.width / 2 - 40,
                y: wa.y + wa.height - 80,
                width: 80,
                height: 60,
            };
        default:
            return m.frame;
        }
    }

    _restoreRect(win, wa) {
        const info = this._tiled.get(win);
        if (info?.before)
            return info.before;
        // Unknown un-maximized size: show a centered 70% preview.
        const w = Math.round(wa.width * 0.7);
        const h = Math.round(wa.height * 0.7);
        return {x: wa.x + (wa.width - w) / 2, y: wa.y + (wa.height - h) / 2, width: w, height: h};
    }

    _ensurePreview() {
        if (!this._preview) {
            this._preview = new St.Widget({
                style_class: 'tile-preview custom-gestures-preview',
                visible: false,
            });
            global.window_group.add_child(this._preview);
        }
        return this._preview;
    }

    _showPreview(m, target) {
        const preview = this._ensurePreview();
        const actor = m.win.get_compositor_private();

        if (!preview.visible) {
            const f = m.frame;
            preview.set_position(f.x, f.y);
            preview.set_size(f.width, f.height);
            preview.opacity = 0;
            preview.show();
        }
        if (actor && actor.get_parent() === global.window_group)
            global.window_group.set_child_above_sibling(preview, actor);

        const r = this._targetRect(m, target);
        preview.remove_all_transitions();
        preview.ease({
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            opacity: target ? 255 : 0,
            duration: PREVIEW_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: isFinished => {
                if (isFinished && !target)
                    preview.hide();
            },
        });
    }

    _hidePreview() {
        if (!this._preview?.visible)
            return;
        const preview = this._preview;
        preview.remove_all_transitions();
        preview.ease({
            opacity: 0,
            duration: PREVIEW_ANIMATION_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => preview.hide(),
        });
    }

    _endManipulation(commit) {
        const m = this._manip;
        this._manip = null;
        if (!m)
            return;

        m.win.disconnectObject(this);
        this._hidePreview();

        if (!commit || !m.target || !isWindowAlive(m.win))
            return;

        const win = m.win;
        switch (m.target) {
        case 'maximize':
            if (win.is_fullscreen())
                break;
            if (!win.is_maximized() && win.can_maximize()) {
                this._tiled.delete(win);
                win.maximize();
            }
            break;

        case 'tile-left':
        case 'tile-right': {
            const before = this._tiled.get(win)?.before ??
                (win.is_maximized() || win.is_fullscreen() ? null : copyRect(win.get_frame_rect()));
            if (win.is_fullscreen())
                win.unmake_fullscreen();
            if (win.is_maximized())
                win.unmaximize();
            const r = this._targetRect(m, m.target);
            win.move_resize_frame(true, r.x, r.y, r.width, r.height);
            this._tiled.set(win, {before, tiled: copyRect(r)});
            break;
        }

        case 'restore':
            if (win.is_fullscreen()) {
                win.unmake_fullscreen();
            } else if (win.is_maximized()) {
                win.unmaximize();
            } else {
                const info = this._tiled.get(win);
                const r = info?.before ?? this._restoreRect(win, m.workArea);
                win.move_resize_frame(true, r.x, r.y, r.width, r.height);
            }
            this._tiled.delete(win);
            break;

        case 'minimize':
            win.minimize();
            break;
        }
    }

    // ---------------------------------------------------------------------
    // Pinch: show desktop / restore
    // ---------------------------------------------------------------------

    _pinchFingersAllowed(fingers) {
        switch (this._settings.get_uint('pinch-finger-mode')) {
        case PinchMode.THREE:
            return fingers === 3;
        case PinchMode.FOUR:
            return fingers === 4;
        default:
            return fingers === 3 || fingers === 4;
        }
    }

    _onPinch(event) {
        const phase = event.get_gesture_phase();

        if (phase === Clutter.TouchpadGesturePhase.BEGIN) {
            this._abortPinch();
            const fingers = event.get_touchpad_gesture_finger_count();
            // 2-finger pinch is app zoom: never touch it.
            if (!this._settings.get_boolean('enable-show-desktop') ||
                !this._pinchFingersAllowed(fingers) ||
                Main.actionMode !== Shell.ActionMode.NORMAL) {
                this._pinchState = PinchState.IGNORED;
                return Clutter.EVENT_PROPAGATE;
            }
            this._pinchState = PinchState.HANDLING;
            this._beginPinch();
        }

        if (this._pinchState !== PinchState.HANDLING)
            return Clutter.EVENT_PROPAGATE;

        switch (phase) {
        case Clutter.TouchpadGesturePhase.BEGIN:
        case Clutter.TouchpadGesturePhase.UPDATE:
            this._updatePinch(event.get_gesture_pinch_scale());
            break;
        case Clutter.TouchpadGesturePhase.END:
            this._endPinch(true);
            this._pinchState = PinchState.NONE;
            break;
        case Clutter.TouchpadGesturePhase.CANCEL:
            this._endPinch(false);
            this._pinchState = PinchState.NONE;
            break;
        }
        return Clutter.EVENT_STOP;
    }

    _visibleWorkspaceWindows() {
        const ws = global.workspace_manager.get_active_workspace();
        const wins = ws.list_windows().filter(w =>
            w.get_window_type() === Meta.WindowType.NORMAL &&
            !w.minimized && !w.is_skip_taskbar() && w.can_minimize());
        return global.display.sort_windows_by_stacking(wins);
    }

    _beginPinch() {
        this._pruneDesktopWindows();
        this._pinch = {
            progress: 0,
            // Spreading fades the visible windows; pinching fades nothing
            // (they're minimized) so we just track the scale.
            fading: this._visibleWorkspaceWindows()
                .map(w => w.get_compositor_private())
                .filter(a => !!a),
        };
    }

    _updatePinch(scale) {
        const p = this._pinch;
        if (!p || !(scale > 0))
            return;
        p.progress = Math.log2(scale) * this._settings.get_double('sensitivity');

        // Live feedback while spreading: fade the windows out.
        const t = Math.clamp(p.progress / PINCH_COMMIT, 0, 1);
        for (const actor of p.fading)
            actor.opacity = Math.round(255 * (1 - 0.6 * t));
    }

    _resetPinchFade(p) {
        for (const actor of p.fading) {
            try {
                actor.opacity = 255;
            } catch {
                // Actor may have been destroyed mid-gesture.
            }
        }
    }

    _endPinch(commit) {
        const p = this._pinch;
        this._pinch = null;
        if (!p)
            return;
        this._resetPinchFade(p);
        if (!commit)
            return;

        if (p.progress >= PINCH_COMMIT)
            this._showDesktop();
        else if (p.progress <= -PINCH_COMMIT)
            this._restoreDesktop();
    }

    _abortPinch() {
        this._endPinch(false);
        this._pinchState = PinchState.NONE;
    }

    _pruneDesktopWindows() {
        this._desktopWindows = this._desktopWindows.filter(w => isWindowAlive(w) && w.minimized);
    }

    _showDesktop() {
        const wins = this._visibleWorkspaceWindows();
        if (wins.length === 0)
            return;
        this._pruneDesktopWindows();
        for (const w of wins) {
            if (!this._desktopWindows.includes(w))
                this._desktopWindows.push(w);
            w.minimize();
        }
    }

    _restoreDesktop() {
        this._pruneDesktopWindows();
        const wins = this._desktopWindows;
        this._desktopWindows = [];
        if (wins.length === 0)
            return;
        // Unminimize bottom→top so stacking is preserved, then focus the top.
        for (const w of wins)
            w.unminimize();
        Main.activateWindow(wins[wins.length - 1], global.get_current_time());
    }
}
