import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {loadPrefs, savePrefs, PREFS_DIR, PREFS_PATH} from './prefs-store.js';

const PROVIDERS = [
    {
        id: 'claude',
        title: 'Claude Code',
        subtitle: 'Reads local cache at ~/.cache/claude-quota.json',
    },
    {
        id: 'codex',
        title: 'Codex',
        subtitle: 'Reads latest rate limits from ~/.codex/sessions',
    },
    {
        id: 'antigravity',
        title: 'Antigravity',
        subtitle: 'Profiles added under Antigravity accounts',
    },
];

function notificationGroup(window) {
    const target = Gio.File.new_for_path(GLib.build_filenamev([PREFS_DIR, 'notify.png']));
    const group = new Adw.PreferencesGroup({title: 'Reset Notification'});
    const row = new Adw.ActionRow({title: 'Picture'});
    const preview = new Gtk.Image({pixel_size: 48});
    const choose = new Gtk.Button({label: 'Choose…', valign: Gtk.Align.CENTER});
    const reset = new Gtk.Button({label: 'Reset', valign: Gtk.Align.CENTER});

    const sync = () => {
        const custom = target.query_exists(null);
        if (custom) preview.set_from_file(target.get_path());
        else preview.set_from_icon_name('dialog-information-symbolic');
        row.subtitle = custom ? 'Custom picture' : 'Default icon';
        reset.sensitive = custom;
    };

    choose.connect('clicked', () => {
        const filter = new Gtk.FileFilter({name: 'PNG or JPEG images'});
        filter.add_mime_type('image/png');
        filter.add_mime_type('image/jpeg');
        const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
        filters.append(filter);
        new Gtk.FileDialog({title: 'Notification picture', filters})
            .open(window, null, (dialog, result) => {
                let file;
                try {
                    file = dialog.open_finish(result);
                } catch {
                    return; // dismissed
                }
                try {
                    GLib.mkdir_with_parents(PREFS_DIR, 0o755);
                    file.copy(target, Gio.FileCopyFlags.OVERWRITE, null, null);
                    sync();
                } catch (e) {
                    console.error(e, 'yotsuburn: save notification picture');
                }
            });
    });
    reset.connect('clicked', () => {
        try {
            target.delete(null);
        } catch (e) {
            console.error(e, 'yotsuburn: reset notification picture');
        }
        sync();
    });

    for (const widget of [preview, choose, reset]) row.add_suffix(widget);
    group.add(row);
    sync();
    return group;
}

export default class YotsuburnPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const prefs = loadPrefs(this.path);

        const page = new Adw.PreferencesPage({
            title: 'yotsuburn',
            icon_name: 'preferences-system-symbolic',
        });

        const group = new Adw.PreferencesGroup({
            title: 'Coding Agents',
            description: 'Choose which local AI quota sources appear in the top bar and popup.',
        });

        for (const p of PROVIDERS) {
            const row = new Adw.SwitchRow({
                title: p.title,
                subtitle: prefs.accounts[p.id]?.map(account => account.name).join(', ') ?? p.subtitle,
                use_markup: false,
                active: Boolean(prefs.providers[p.id]),
            });
            row.connect('notify::active', () => {
                try {
                    const latest = loadPrefs(this.path);
                    latest.providers[p.id] = row.active;
                    savePrefs(latest);
                } catch (e) {
                    console.error(e, 'yotsuburn: save prefs');
                }
            });
            group.add(row);
        }
        page.add(group);

        page.add(notificationGroup(window));

        const home = GLib.get_home_dir();
        const displayPath = PREFS_PATH.startsWith(home)
            ? '~' + PREFS_PATH.slice(home.length) : PREFS_PATH;
        const infoGroup = new Adw.PreferencesGroup({
            title: 'Configuration File',
        });
        infoGroup.add(new Adw.ActionRow({
            title: 'JSON preferences and account sources',
            subtitle: displayPath,
            subtitle_selectable: true,
        }));
        page.add(infoGroup);

        window.add(page);
    }
}
