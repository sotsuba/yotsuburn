import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const PROVIDER_IDS = ['claude', 'codex', 'antigravity'];
export const PANEL_BOXES = ['left', 'center', 'right'];

export const DEFAULT_PREFS = Object.freeze({
    providers: Object.freeze({
        claude: true,
        codex: true,
        antigravity: true,
    }),
    panel: Object.freeze({
        box: 'right',
        index: 0,
    }),
});

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');

export const PREFS_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'yotsuburn']);
export const PREFS_PATH = GLib.build_filenamev([PREFS_DIR, 'prefs.json']);

function readJson(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const [, bytes] = file.load_contents(null);
        return parseObject(bytes);
    } catch {
        return null;
    }
}

function parseObject(bytes) {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

async function readJsonAsync(path, cancellable) {
    try {
        const [bytes] = await Gio.File.new_for_path(path).load_contents_async(cancellable);
        return parseObject(bytes);
    } catch (e) {
        if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) throw e;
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
    const basePanel = base?.panel ?? DEFAULT_PREFS.panel;
    const rawPanel = raw?.panel && typeof raw.panel === 'object' ? raw.panel : {};
    const box = PANEL_BOXES.includes(rawPanel.box)
        ? rawPanel.box
        : PANEL_BOXES.includes(basePanel.box) ? basePanel.box : DEFAULT_PREFS.panel.box;
    const index = Number.isInteger(rawPanel.index) && rawPanel.index >= 0
        ? rawPanel.index
        : Number.isInteger(basePanel.index) && basePanel.index >= 0 ? basePanel.index : DEFAULT_PREFS.panel.index;
    return {providers, accounts, panel: {box, index}};
}

export function loadPrefs(extPath = null, userPath = PREFS_PATH) {
    const bundled = extPath ? readJson(GLib.build_filenamev([extPath, 'prefs.json'])) : null;
    const base = normalizePrefs(bundled, DEFAULT_PREFS);
    const user = readJson(userPath);
    return normalizePrefs(user, base);
}

// Same as loadPrefs, without blocking: the shell process uses this one.
export async function loadPrefsAsync(extPath = null, userPath = PREFS_PATH, cancellable = null) {
    const [bundled, user] = await Promise.all([
        extPath ? readJsonAsync(GLib.build_filenamev([extPath, 'prefs.json']), cancellable) : null,
        readJsonAsync(userPath, cancellable),
    ]);
    return normalizePrefs(user, normalizePrefs(bundled, DEFAULT_PREFS));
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

export async function savePrefsAsync(prefs, userPath = PREFS_PATH, cancellable = null) {
    const normalized = normalizePrefs(prefs, DEFAULT_PREFS);
    GLib.mkdir_with_parents(GLib.path_get_dirname(userPath), 0o755);
    const payload = new TextEncoder().encode(JSON.stringify(normalized, null, 2) + '\n');
    await Gio.File.new_for_path(userPath).replace_contents_bytes_async(new GLib.Bytes(payload),
        null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, cancellable);
    return normalized;
}
