import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {PREFS_DIR} from './prefs-store.js';
import {checkResets} from './resets.js';

// Optional picture supplied by the user; none is shipped.
const IMAGE_PATH = GLib.build_filenamev([PREFS_DIR, 'notify.png']);

// Kept on disk: the extension is off on the lock screen, so memory would lose it.
const STATE_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), 'yotsuburn']);
const STATE_PATH = GLib.build_filenamev([STATE_DIR, 'blocked.json']);

function load() {
    try {
        const [, bytes] = GLib.file_get_contents(STATE_PATH);
        const obj = JSON.parse(new TextDecoder().decode(bytes));
        return obj && typeof obj === 'object' ? obj : {};
    } catch {
        return {};
    }
}

function show(title, body) {
    // Loaded as bytes: GNOME caches file icons by path and would keep a replaced picture.
    let gicon;
    try {
        const [, bytes] = GLib.file_get_contents(IMAGE_PATH);
        gicon = Gio.BytesIcon.new(new GLib.Bytes(bytes));
    } catch {
        gicon = new Gio.ThemedIcon({name: 'dialog-information-symbolic'});
    }
    // The MessageTray API changed in GNOME 46.
    if (parseInt(Config.PACKAGE_VERSION) >= 46) {
        const source = new MessageTray.Source({title: 'yotsuburn', icon: gicon});
        Main.messageTray.add(source);
        source.addNotification(new MessageTray.Notification({source, title, body, gicon}));
    } else {
        const source = new MessageTray.Source('yotsuburn', null);
        Main.messageTray.add(source);
        source.showNotification(new MessageTray.Notification(source, title, body, {gicon}));
    }
}

// Same look as a real one, without touching the saved blocked accounts.
export function testNotification() {
    show('Test account is back', 'Limit has reset.');
}

export class ResetNotifier {
    constructor() {
        this._saved = load();
    }

    update(accounts, now) {
        const {blocked, back} = checkResets(this._saved, accounts, now);
        const changed = JSON.stringify(blocked) !== JSON.stringify(this._saved);
        this._saved = blocked;
        if (changed) {
            try {
                GLib.mkdir_with_parents(STATE_DIR, 0o700);
                GLib.file_set_contents(STATE_PATH, JSON.stringify(blocked));
            } catch (e) {
                console.warn('yotsuburn: cannot save blocked accounts: ' + e.message);
            }
        }
        if (back.length === 1)
            show(back[0] + ' is back', 'Limit has reset.');
        else if (back.length > 1)
            show(back.length + ' accounts are back', back.join('\n'));
    }
}
