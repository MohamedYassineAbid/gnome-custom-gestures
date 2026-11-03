import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class CustomGesturesPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        // Keep settings alive as long as the window.
        window._settings = settings;

        const page = new Adw.PreferencesPage({
            title: 'Gestures',
            icon_name: 'input-touchpad-symbolic',
        });
        window.add(page);

        const swipe = new Adw.PreferencesGroup({
            title: 'Three-finger swipe',
            description: 'Turning one off gives that direction back to GNOME (workspaces / overview).',
        });
        page.add(swipe);
        swipe.add(this._switch(settings, 'enable-window-switcher',
            'Switch windows', 'Swipe left or right to move through open windows, release to focus'));
        swipe.add(this._switch(settings, 'switcher-live-preview',
            'Live window preview', 'Show the selected window itself while switching, with smooth fades'));
        swipe.add(this._switch(settings, 'enable-window-manipulation',
            'Manage the focused window',
            'Up: maximize · Down: restore or minimize · Rest fingers, then left/right: tile'));

        const pinch = new Adw.PreferencesGroup({title: 'Pinch'});
        page.add(pinch);
        pinch.add(this._switch(settings, 'enable-show-desktop',
            'Show desktop', 'Spread fingers to show the desktop, pinch to bring windows back'));

        const fingers = new Adw.ComboRow({
            title: 'Fingers',
            model: Gtk.StringList.new(['3 or 4', 'Only 3', 'Only 4']),
        });
        settings.bind('pinch-finger-mode', fingers, 'selected', Gio.SettingsBindFlags.DEFAULT);
        pinch.add(fingers);

        const panel = new Adw.PreferencesGroup({title: 'Top bar'});
        page.add(panel);
        panel.add(this._switch(settings, 'enable-panel-scroll-volume',
            'Scroll to change volume', 'Scroll up or down anywhere on the top bar'));

        const tuning = new Adw.PreferencesGroup({title: 'Tuning'});
        page.add(tuning);

        const sensitivity = Adw.SpinRow.new_with_range(0.3, 3.0, 0.1);
        sensitivity.set({title: 'Sensitivity', subtitle: 'Higher means less finger travel', digits: 1});
        settings.bind('sensitivity', sensitivity, 'value', Gio.SettingsBindFlags.DEFAULT);
        tuning.add(sensitivity);

        const hold = Adw.SpinRow.new_with_range(50, 1000, 25);
        hold.set({title: 'Hold time before tiling (ms)', subtitle: 'How long to rest three fingers before swiping to tile'});
        settings.bind('hold-delay', hold, 'value', Gio.SettingsBindFlags.DEFAULT);
        tuning.add(hold);

        const info = new Adw.PreferencesGroup({
            title: 'Four-finger swipe',
            description: 'Left/right switches workspaces and up/down opens the overview. ' +
                'These are GNOME\'s built-in gestures; this extension leaves them alone.',
        });
        page.add(info);
    }

    _switch(settings, key, title, subtitle) {
        const row = new Adw.SwitchRow({title, subtitle});
        settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }
}
