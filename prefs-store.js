import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const PROVIDER_IDS = ['claude', 'codex', 'antigravity'];

export const DEFAULT_PREFS = Object.freeze({
    providers: Object.freeze({
        claude: true,
        codex: true,
        antigravity: true,
    }),
});

export const PREFS_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'yotsuburn']);
export const PREFS_PATH = GLib.build_filenamev([PREFS_DIR, 'prefs.json']);

function readJson(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const [, bytes] = file.load_contents(null);
        const parsed = JSON.parse(new TextDecoder().decode(bytes));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function normalizePrefs(raw, base = DEFAULT_PREFS) {
    const baseProviders = base?.providers ?? DEFAULT_PREFS.providers;
    const rawProviders = raw?.providers && typeof raw.providers === 'object' ? raw.providers : {};
    const providers = {};
    for (const id of PROVIDER_IDS) {
        if (typeof rawProviders[id] === 'boolean')
            providers[id] = rawProviders[id];
        else if (typeof baseProviders[id] === 'boolean')
            providers[id] = baseProviders[id];
        else
            providers[id] = true;
    }
    const accounts = {};
    for (const id of PROVIDER_IDS) {
        const entries = raw?.accounts?.[id] ?? base?.accounts?.[id];
        if (!Array.isArray(entries)) continue;
        const profiles = [];
        for (const entry of entries) {
            const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
            const path = typeof entry?.path === 'string' ? entry.path.trim() : '';
            if (name && (path.startsWith('/') || path.startsWith('~/')))
                profiles.push({name, path});
        }
        if (profiles.length) accounts[id] = profiles;
    }
    return {providers, accounts};
}

export function loadPrefs(extPath = null, userPath = PREFS_PATH) {
    const bundled = extPath ? readJson(GLib.build_filenamev([extPath, 'prefs.json'])) : null;
    const base = normalizePrefs(bundled, DEFAULT_PREFS);
    const user = readJson(userPath);
    return normalizePrefs(user, base);
}

export function savePrefs(prefs, userPath = PREFS_PATH) {
    const normalized = normalizePrefs(prefs, DEFAULT_PREFS);
    const dir = GLib.path_get_dirname(userPath);
    GLib.mkdir_with_parents(dir, 0o755);
    const file = Gio.File.new_for_path(userPath);
    const payload = new TextEncoder().encode(JSON.stringify(normalized, null, 2) + '\n');
    file.replace_contents(payload, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    return normalized;
}
