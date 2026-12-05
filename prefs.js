import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {loadPrefs, savePrefs, PREFS_PATH} from './prefs-store.js';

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
                    logError(e, 'yotsuburn: save prefs');
                }
            });
            group.add(row);
        }
        page.add(group);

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
