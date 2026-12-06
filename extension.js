import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    MIN, HOUR, DAY, TONE_RGB,
    duration, resetText, spanTag, parseIsoUnix,
    analyse, worst, ringPair, tooltipFor,
} from './pace.js';
import {ResetNotifier, testNotification} from './notify.js';
import {UNKNOWN, backAt} from './resets.js';
import {loadPrefsAsync, savePrefsAsync, PANEL_BOXES, PREFS_DIR, PREFS_PATH} from './prefs-store.js';

// All file reads run async so a slow disk never stalls the shell's main loop.
Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.FileEnumerator.prototype, 'close_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.InputStream.prototype, 'close_async');

const PRIO = GLib.PRIORITY_DEFAULT;

function isCancelled(e) {
    return Boolean(e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}

const HOME = GLib.get_home_dir();
const CLAUDE_CACHE = GLib.build_filenamev([HOME, '.cache', 'claude-quota.json']);
// Providers whose accounts are managed by scripts/yotsu. `source` is the file or
// folder in each profile that the card reads; only agy can refresh or import.
const PROFILE_KINDS = [
    {id: 'claude', cli: 'claude', label: 'Claude accounts', source: 'quota.json'},
    {id: 'codex', cli: 'codex', label: 'Codex accounts', source: 'sessions'},
    {id: 'antigravity', cli: 'agy', label: 'Antigravity accounts', source: 'quota.json',
        importable: true, refreshable: true},
].map(k => ({...k, root: GLib.build_filenamev([GLib.get_user_data_dir(), 'yotsuburn', k.cli])}));
const CODEX_SESSIONS = GLib.build_filenamev([HOME, '.codex', 'sessions']);
const DEFAULT_PATHS = {claude: CLAUDE_CACHE, codex: CODEX_SESSIONS};
const TAIL_BYTES = 256 * 1024; // Codex rollout files grow to MBs; the latest event is at the end

const AGY_TAGS = {
    'gemini-5h': ['5h', 0, 'primary'],
    'gemini-weekly': ['7d', 1, 'primary'],
    'Gemini Models 5h': ['5h', 0, 'primary'],
    'Gemini Models weekly': ['7d', 1, 'primary'],
    '3p-5h': ['5h', 2, '3p'],
    '3p-weekly': ['7d', 3, '3p'],
};

function formatAgyTier(raw) {
    if (typeof raw !== 'string') return '';
    return raw.trim().replace(/^Antigravity\s+/i, '').replace(/\s+Quota$/i, '').trim();
}

// Card, chip and urgency follow the main quota; 3P model pools only show in their own section.
function primaryOf(p) {
    const windows = p.windows.filter(w => w.group !== '3p');
    return windows.some(w => w.state === 'known') ? {...p, windows} : p;
}

function backText(ts, now) {
    return ts === UNKNOWN ? 'Limit reached' : 'Back in ' + duration(ts - now);
}

// ---------- sources ----------

async function readJson(file, now, cancellable) {
    try {
        const [bytes] = await file.load_contents_async(cancellable);
        const obj = JSON.parse(new TextDecoder().decode(bytes));
        if (!obj || typeof obj !== 'object' || Array.isArray(obj))
            return {missing: false, error: 'Unreadable report'};
        const info = await file.query_info_async('time::modified', Gio.FileQueryInfoFlags.NONE,
            PRIO, cancellable);
        const mtime = info.get_modification_date_time().to_unix();
        return {obj, mtime: Math.min(now, mtime)};
    } catch (e) {
        if (isCancelled(e)) throw e;
        const missing = Boolean(e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND));
        return {missing, error: missing ? null : 'Unreadable report'};
    }
}

function provider(id, label, title, hint, data, now, buildWindows) {
    const p = {id, label, title, hint, windows: [], reportedAt: null, missing: true, error: null};
    if (!data || data.missing || data.error) {
        p.error = data?.error ?? null;
        return p;
    }
    p.reportedAt = data.reportedAt;
    p.windows = buildWindows(data)
        .map(w => analyse(w, now, data.reportedAt))
        .sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
    // A blocked weekly window makes that group's short windows irrelevant: hide them.
    const blocked = new Set(p.windows
        .filter(w => w.span >= DAY && w.tone === 'blocked').map(w => w.group));
    p.windows = p.windows.filter(w => !(blocked.has(w.group) && w.span && w.span < DAY));
    p.missing = p.windows.length === 0;
    return p;
}

async function loadClaude(file, now, cancellable) {
    const r = await readJson(file, now, cancellable);
    const data = r.obj ? {obj: r.obj, reportedAt: r.mtime} : r;
    return provider('claude', 'Claude', 'Claude Code', 'send a message in Claude Code', data, now, ({obj}) =>
        [['five_hour', '5h', 5 * HOUR, 0], ['seven_day', '7d', 7 * DAY, 1]]
            .filter(([k]) => obj[k])
            .map(([k, tag, span, order]) => ({
                key: k, tag, span, order, group: 'primary',
                used: obj[k].used_percentage, reset: obj[k].resets_at,
            })));
}

async function loadAgy(file, now, cancellable) {
    const r = await readJson(file, now, cancellable);
    let data = r;
    if (r.obj) {
        const u = r.obj.updated_at;
        data = {obj: r.obj, reportedAt: Number.isSafeInteger(u) && u > 0 ? Math.min(now, u) : r.mtime};
    }
    const p = provider('antigravity', 'AGY', 'Antigravity', 'open agy once (statusline is set)', data, now,
        ({obj, reportedAt}) => {
            const quota = obj.quota && typeof obj.quota === 'object' ? obj.quota : {};
            return Object.entries(quota)
                .filter(([, v]) => v && typeof v === 'object' && v.disabled !== true)
                .map(([key, v]) => {
                    const is5h = /5h/i.test(key);
                    const isWeek = /week|7d/i.test(key);
                    const [tag, order, group] = AGY_TAGS[key] ?? [key, 100,
                        /3p|claude|gpt/i.test(key) ? '3p' : 'primary'];
                    let reset = parseIsoUnix(v.reset_time);
                    if (reset === null && Number.isFinite(v.reset_in_seconds))
                        reset = reportedAt + v.reset_in_seconds;
                    const frac = Number.isFinite(v.remaining_fraction) ? v.remaining_fraction : null;
                    return {
                        key, tag, order, group, reset,
                        span: is5h ? 5 * HOUR : isWeek ? 7 * DAY : null,
                        used: frac === null ? null : (1 - frac) * 100,
                        amount: frac === null && Number.isFinite(v.remaining_amount) ? v.remaining_amount : null,
                    };
                });
        });
    p.email = typeof r.obj?.email === 'string' ? r.obj.email.trim().toLowerCase() : '';
    p.planTier = formatAgyTier(r.obj?.plan_tier);
    p.title = 'Antigravity';
    return p;
}

// Every child of `dir`, read in batches; a missing or unreadable dir yields nothing.
async function listChildren(dir, attrs, cancellable) {
    const infos = [];
    let en;
    try {
        en = await dir.enumerate_children_async(attrs, Gio.FileQueryInfoFlags.NONE, PRIO, cancellable);
    } catch (e) {
        if (isCancelled(e)) throw e;
        return infos; // missing dir: no sessions yet
    }
    try {
        for (;;) {
            const batch = await en.next_files_async(64, PRIO, cancellable);
            if (!batch.length) break;
            infos.push(...batch);
        }
    } catch (e) {
        if (isCancelled(e)) throw e;
    } finally {
        en.close_async(PRIO, null).catch(() => {});
    }
    return infos;
}

async function childDirs(dir, cancellable) {
    const infos = await listChildren(dir, 'standard::name,standard::type', cancellable);
    return infos.filter(i => i.get_file_type() === Gio.FileType.DIRECTORY)
        .map(i => i.get_name()).sort().reverse().map(n => dir.get_child(n));
}

// Newest rollout files from the two most recent day folders (a session can span midnight).
async function newestCodexFiles(root, cancellable) {
    const days = [];
    outer:
    for (const y of await childDirs(root, cancellable)) {
        for (const m of await childDirs(y, cancellable)) {
            for (const d of await childDirs(m, cancellable)) {
                days.push(d);
                if (days.length >= 2) break outer;
            }
        }
    }
    const files = [];
    for (const day of days) {
        const infos = await listChildren(day, 'standard::name,standard::size,time::modified', cancellable);
        for (const info of infos) {
            if (info.get_name().endsWith('.jsonl')) {
                files.push({
                    file: day.get_child(info.get_name()),
                    size: info.get_size(),
                    mtime: info.get_modification_date_time().to_unix(),
                });
            }
        }
    }
    return files.sort((a, b) => b.mtime - a.mtime).slice(0, 4);
}

async function readTail(file, size, cancellable) {
    const stream = await file.read_async(PRIO, cancellable);
    try {
        // Seeking a local file stream is an lseek, not a blocking read.
        if (size > TAIL_BYTES) stream.seek(size - TAIL_BYTES, GLib.SeekType.SET, null);
        const chunks = [];
        let total = 0;
        for (;;) {
            const b = await stream.read_bytes_async(TAIL_BYTES, PRIO, cancellable);
            if (b.get_size() === 0) break;
            chunks.push(b.toArray());
            total += b.get_size();
        }
        const all = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
            all.set(c, off);
            off += c.length;
        }
        return new TextDecoder().decode(all);
    } finally {
        stream.close_async(PRIO, null).catch(() => {});
    }
}

function lastCodexLimits(text) {
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"rate_limits"') || !lines[i].includes('"primary"')) continue;
        try {
            const ev = JSON.parse(lines[i]);
            const rl = ev.payload?.rate_limits;
            if (rl?.primary && (rl.limit_id ?? 'codex') === 'codex')
                return {rl, ts: parseIsoUnix(ev.timestamp)};
        } catch {
            // first line of the tail is usually cut in half
        }
    }
    return null;
}

class CodexSource {
    constructor(root) {
        this._root = root;
        this._cache = new Map(); // path -> {mtime, size, hit}
    }

    clearCache() {
        this._cache.clear();
    }

    async load(now, cancellable) {
        let data = {missing: true};
        for (const f of await newestCodexFiles(this._root, cancellable)) {
            const path = f.file.get_path();
            let c = this._cache.get(path);
            if (!c || c.mtime !== f.mtime || c.size !== f.size) {
                let hit = null;
                try {
                    hit = lastCodexLimits(await readTail(f.file, f.size, cancellable));
                } catch (e) {
                    if (isCancelled(e)) throw e;
                    // file rotated mid-read
                }
                c = {mtime: f.mtime, size: f.size, hit};
                this._cache.set(path, c);
            }
            if (c.hit) {
                data = {rl: c.hit.rl, reportedAt: Math.min(now, c.hit.ts ?? f.mtime)};
                break;
            }
        }
        if (this._cache.size > 16) this._cache.clear();
        return provider('codex', 'Codex', 'Codex', 'send a message in Codex', data, now, ({rl, reportedAt}) =>
            [['primary', 0], ['secondary', 1]]
                .filter(([k]) => rl[k] && Number.isFinite(rl[k].window_minutes))
                .map(([k, order]) => {
                    const span = rl[k].window_minutes * MIN;
                    const reset = Number.isFinite(rl[k].resets_at) ? rl[k].resets_at
                        : Number.isFinite(rl[k].resets_in_seconds) ? reportedAt + rl[k].resets_in_seconds : null;
                    return {
                        key: k, tag: spanTag(span), order, group: 'primary',
                        span, used: rl[k].used_percent, reset,
                    };
                }));
    }
}

// ---------- widgets ----------

function vbox(style_class) {
    const v = 'orientation' in St.BoxLayout.prototype
        ? {orientation: Clutter.Orientation.VERTICAL} : {vertical: true};
    return new St.BoxLayout({...v, style_class, x_expand: true});
}

class BarTooltip {
    constructor() {
        this._label = new St.Label({
            style_class: 'yb-tooltip',
            visible: false,
            reactive: false,
        });
        Main.layoutManager.uiGroup.add_child(this._label);
    }

    show(actor, text) {
        if (!text || !actor.mapped) {
            this.hide();
            return;
        }
        this._label.text = text;
        this._label.show();
        const [, natW] = this._label.get_preferred_width(-1);
        const [, natH] = this._label.get_preferred_height(-1);
        const [ax, ay] = actor.get_transformed_position();
        const [aw] = actor.get_transformed_size();
        const mon = Main.layoutManager.findMonitorForActor(actor) ?? Main.layoutManager.primaryMonitor;
        let x = Math.round(ax + aw / 2 - natW / 2);
        let y = Math.round(ay - natH - 6);
        if (mon) {
            x = Math.max(mon.x + 8, Math.min(mon.x + mon.width - natW - 8, x));
            if (y < mon.y + 8) y = Math.round(ay + actor.height + 6);
        }
        this._label.set_position(x, y);
        Main.layoutManager.uiGroup.set_child_above_sibling(this._label, null);
    }

    hide() {
        if (this._label) this._label.hide();
    }

    destroy() {
        if (this._label) {
            this._label.destroy();
            this._label = null;
        }
    }
}

// Two-zone pace bar: dark future track, shaded elapsed budget zone, coloured usage fill,
// and a crisp white elapsed-time tick protruding slightly above/below the pill.
function usageBar(getWindow, onHoverChange) {
    const area = new St.DrawingArea({
        style_class: 'yb-bar',
        y_align: Clutter.ActorAlign.CENTER,
        x_expand: true,
        reactive: true,
        track_hover: true,
    });
    area.connect('notify::hover', () => onHoverChange(area, area.hover));
    area.connect('repaint', () => {
        const w = getWindow();
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        const barH = Math.min(8, Math.max(4, height - 4));
        const barY = (height - barH) / 2;
        const r = barH / 2;
        if (r > 0 && width > barH) {
            cr.save();
            cr.arc(r, barY + r, r, Math.PI / 2, 3 * Math.PI / 2);
            cr.arc(width - r, barY + r, r, -Math.PI / 2, Math.PI / 2);
            cr.closePath();
            cr.clip();

            // 1. Future track
            cr.setSourceRGBA(0x1f / 255, 0x20 / 255, 0x24 / 255, 1);
            cr.paint();

            // 2. Shaded elapsed-time budget zone
            if (w && w.timeFrac !== null && w.timeFrac !== undefined && w.timeFrac > 0) {
                cr.setSourceRGBA(0x46 / 255, 0x49 / 255, 0x52 / 255, 1);
                cr.rectangle(0, barY, width * w.timeFrac, barH);
                cr.fill();
            }

            // 3. Usage fill
            if (w?.state === 'known' && w.used > 0) {
                const [cR, cG, cB] = TONE_RGB[w.tone ?? 'normal'];
                cr.setSourceRGBA(cR / 255, cG / 255, cB / 255, 1);
                cr.rectangle(0, barY, width * w.used / 100, barH);
                cr.fill();
            }
            cr.restore();

            // 4. Protruding white elapsed-time tick with subtle dark casing
            if (w && w.timeFrac !== null && w.timeFrac !== undefined) {
                const x = Math.round(Math.max(2, Math.min(width - 2, width * w.timeFrac)));
                cr.setSourceRGBA(0x1e / 255, 0x1f / 255, 0x23 / 255, 0.95);
                cr.rectangle(x - 2.5, 0, 5, height);
                cr.fill();
                cr.setSourceRGBA(1, 1, 1, 0.98);
                cr.rectangle(x - 1.25, 0.5, 2.5, height - 1);
                cr.fill();
            }
        }
        cr.$dispose();
    });
    return area;
}

class WindowRow {
    constructor(tooltip) {
        this._tooltip = tooltip;
        this._w = null;
        this._now = 0;
        this.box = new St.BoxLayout({style_class: 'yb-row', x_expand: true});
        this._tag = new St.Label({style_class: 'yb-tag', y_align: Clutter.ActorAlign.CENTER});
        this._bar = usageBar(
            () => this._w,
            (actor, hover) => {
                if (hover) this._tooltip.show(actor, tooltipFor(this._w, this._now, this._clock));
                else this._tooltip.hide();
            }
        );
        const stats = new St.BoxLayout({style_class: 'yb-stats', y_align: Clutter.ActorAlign.CENTER});
        this._pct = new St.Label({style_class: 'yb-pct', y_align: Clutter.ActorAlign.CENTER});
        this._reset = new St.Label({style_class: 'yb-reset', y_align: Clutter.ActorAlign.CENTER});
        stats.add_child(this._pct);
        stats.add_child(this._reset);
        for (const a of [this._tag, this._bar, stats]) this.box.add_child(a);
    }

    update(w, now, clock, dimZero = false) {
        this._w = w;
        this._now = now;
        this._clock = clock;
        this._tag.text = w.tag;
        this._pct.text = w.state === 'known' ? Math.round(w.used) + '%'
            : w.state === 'amount' ? w.amount + ' left' : '—';
        this._pct.style_class = 'yb-pct yb-' + w.tone;
        // Always the reset time; the tone colours it, and the tooltip explains the pace.
        this._reset.text = resetText(w.reset, now);
        this._reset.style_class = 'yb-reset' + (w.tone === 'normal' ? '' : ' yb-' + w.tone);
        const dimmed = w.state === 'elapsed' || (dimZero && w.state === 'known' && w.used === 0);
        this.box.opacity = dimmed ? 145 : 255;
        this._bar.queue_repaint();
    }
}

class ProviderCard {
    constructor(parent, id, iconPath, tooltip) {
        this._tooltip = tooltip;
        this._primarySig = '';
        this._extraSig = '';
        this._primaryRows = [];
        this._extraRows = [];

        // One account inside its provider card: name | sync age, then the full rows.
        this.box = vbox('yb-acct');
        parent.add_child(this.box);
        this.severity = 0;
        this.urgency = 0;

        const head = new St.BoxLayout({style_class: 'yb-card-head', x_expand: true});
        this._subtitle = new St.Label({style_class: 'yb-card-subtitle yb-card-account', x_expand: true,
            y_align: Clutter.ActorAlign.CENTER});
        this._subtitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._age = new St.Label({style_class: 'yb-sync', y_align: Clutter.ActorAlign.CENTER});
        // Use / Open for managed profiles, shown while the pointer is over the account.
        this._actions = new St.BoxLayout({style_class: 'yb-acct-actions', visible: false});
        this._useBtn = this._actionBtn('Use', () => this._onUse?.());
        this._openBtn = this._actionBtn('Open', () => this._onOpen?.());
        this.box.reactive = true;
        this.box.track_hover = true;
        this.box.connect('notify::hover', () => this._syncActions());
        head.add_child(this._subtitle);
        head.add_child(this._actions);
        head.add_child(this._age);
        this.box.add_child(head);

        this._body = vbox('yb-card-body');
        this.box.add_child(this._body);

        // An exhausted pool shows only this countdown instead of its bars.
        this._primaryBack = new St.Label({style_class: 'yb-back', visible: false});
        this._body.add_child(this._primaryBack);

        // Primary rows
        this._primaryBox = vbox('yb-rows');
        this._body.add_child(this._primaryBox);

        // 3P models (Antigravity): always shown under a small label.
        this._extraWrap = vbox('yb-extra-wrap');
        this._extraWrap.visible = false;
        this._extraLabel = new St.Label({text: '3P models', style_class: 'yb-extra-label'});
        this._extraWrap.add_child(this._extraLabel);
        this._extraBack = new St.Label({style_class: 'yb-back', visible: false});
        this._extraWrap.add_child(this._extraBack);
        this._extraBox = vbox('yb-rows');
        this._extraWrap.add_child(this._extraBox);
        this._body.add_child(this._extraWrap);
    }

    _actionBtn(label, action) {
        const btn = new St.Button({label, style_class: 'yb-profile-btn yb-acct-btn', can_focus: true});
        btn.connect('clicked', action);
        this._actions.add_child(btn);
        return btn;
    }

    _syncActions() {
        const managed = Boolean(this._onOpen);
        this._actions.visible = managed && this.box.hover;
        this._useBtn.visible = managed && !this._active;
    }

    // active: the account the next session uses; markActive: show the dot when multiple accounts exist.
    setProfile({active = false, markActive = active, onUse = null, onOpen = null} = {}) {
        this._active = active;
        this._markActive = markActive;
        this._onUse = onUse;
        this._onOpen = onOpen;
        this._subtitle.text = (markActive ? '● ' : '') + this._account;
        this._syncActions();
    }

    _syncRows(container, windows, existing, prevSig) {
        const sig = windows.map(w => w.key).join('|');
        if (sig === prevSig) return {rows: existing, sig};
        container.destroy_all_children();
        const rows = windows.map(() => new WindowRow(this._tooltip));
        for (const r of rows) container.add_child(r.box);
        return {rows, sig};
    }

    // keepMissing: show the header (and Use / Open) even before the first report.
    update(p, enabled, now, clock, keepMissing = false) {
        const show = enabled && (!p.missing || keepMissing);
        this.box.visible = show;
        if (!show) return;

        this._account = p.account || 'default';
        this._subtitle.text = (this._markActive ? '● ' : '') + this._account;
        this._body.visible = !p.missing;
        if (p.missing) {
            this._age.text = p.error ?? 'no report yet';
            this._age.style_class = 'yb-sync';
            this.severity = 0;
            this.urgency = 0;
            return;
        }
        const age = now - p.reportedAt;
        const stale = age > HOUR;
        // Stale: say so in the header and grey out only the numbers below it.
        this._age.text = stale ? 'stale · ' + duration(age) + ' ago'
            : age < MIN ? 'just now' : duration(age) + ' ago';
        this._age.style_class = stale ? 'yb-sync yb-stale' : 'yb-sync';
        this._body.opacity = stale ? 110 : 255;

        const w0 = worst(primaryOf(p));
        this.severity = {blocked: 2, warning: 1}[w0?.tone] ?? 0;
        this.urgency = w0?.used ?? 0;

        const primary = p.windows.filter(w => w.group !== '3p');
        const extra = p.windows.filter(w => w.group === '3p');

        const ps = this._syncRows(this._primaryBox, primary, this._primaryRows, this._primarySig);
        this._primaryRows = ps.rows;
        this._primarySig = ps.sig;
        primary.forEach((w, i) => this._primaryRows[i].update(w, now, clock, false));

        const primaryBack = backAt(primary);
        this._primaryBox.visible = primaryBack === null;
        this._primaryBack.visible = primaryBack !== null;
        if (primaryBack !== null) this._primaryBack.text = backText(primaryBack, now);

        this._extraWrap.visible = extra.length > 0;
        // Untouched 3P models collapse to one dim line instead of empty bars.
        const unused = extra.every(w => w.state !== 'known' || w.used === 0);
        this._extraLabel.text = unused ? '3P models · unused' : '3P models';
        const extraBack = backAt(extra);
        this._extraBox.visible = !unused && extraBack === null;
        this._extraBack.visible = extraBack !== null;
        if (extraBack !== null) this._extraBack.text = backText(extraBack, now);
        if (extra.length > 0) {
            const es = this._syncRows(this._extraBox, extra, this._extraRows, this._extraSig);
            this._extraRows = es.rows;
            this._extraSig = es.sig;
            extra.forEach((w, i) => this._extraRows[i].update(w, now, clock, true));
        }
    }
}

// Concentric dual rings in the top bar: outer ring = weekly (7d), inner ring = short (5h).
// Arc = used (clockwise from 12 o'clock), white tick = time passed in that window.
function usageRings(getPair) {
    const area = new St.DrawingArea({style_class: 'yb-ring', y_align: Clutter.ActorAlign.CENTER});
    area.connect('repaint', () => {
        const {outer, inner} = getPair();
        const cr = area.get_context();
        const [width, height] = area.get_surface_size();
        const size = Math.min(width, height);
        const lw = Math.max(2, Math.round(size / 8));
        const gap = Math.max(1, Math.round(size / 16));
        const cx = width / 2;
        const cy = height / 2;
        const top = -Math.PI / 2;
        const fg = area.get_theme_node().get_foreground_color();
        const rgba = (rgb, alpha) => cr.setSourceRGBA(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, alpha);
        const fgRgb = [fg.red, fg.green, fg.blue];
        const ring = (w, r) => {
            if (r <= lw / 2) return;
            cr.setLineWidth(lw);
            rgba(fgRgb, 0.25);
            cr.arc(cx, cy, r, 0, 2 * Math.PI);
            cr.stroke();
            if (w?.state === 'known' && w.used > 0) {
                rgba(TONE_RGB[w.tone], 1);
                cr.arc(cx, cy, r, top, top + 2 * Math.PI * Math.min(1, w.used / 100));
                cr.stroke();
            }
            if (w?.state === 'known' && w.timeFrac !== null) {
                const t = top + 2 * Math.PI * w.timeFrac;
                cr.setLineWidth(1.5);
                rgba(fgRgb, 0.95);
                cr.moveTo(cx + Math.cos(t) * (r - lw / 2 - 0.5), cy + Math.sin(t) * (r - lw / 2 - 0.5));
                cr.lineTo(cx + Math.cos(t) * (r + lw / 2 + 0.5), cy + Math.sin(t) * (r + lw / 2 + 0.5));
                cr.stroke();
            }
        };
        const rOuter = size / 2 - lw / 2 - 0.5;
        ring(outer, rOuter);
        ring(inner, rOuter - lw - gap);
        cr.$dispose();
    });
    return area;
}

// Crisp pill toggle switch matching the emerald/slate UI palette.
function pillSwitch(getActive) {
    const area = new St.DrawingArea({
        style_class: 'yb-switch',
        y_align: Clutter.ActorAlign.CENTER,
    });
    area.connect('repaint', () => {
        const active = Boolean(getActive());
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const r = h / 2;
        if (r > 0 && w > h) {
            cr.arc(r, r, r, Math.PI / 2, 3 * Math.PI / 2);
            cr.arc(w - r, r, r, -Math.PI / 2, Math.PI / 2);
            cr.closePath();
            if (active)
                cr.setSourceRGBA(0xc9 / 255, 0xcd / 255, 0xd4 / 255, 1);
            else
                cr.setSourceRGBA(0x4b / 255, 0x55 / 255, 0x63 / 255, 1);
            cr.fill();

            const kr = r - 2;
            const kx = active ? w - r : r;
            cr.arc(kx, r, kr, 0, 2 * Math.PI);
            if (active) cr.setSourceRGBA(0x1f / 255, 0x20 / 255, 0x24 / 255, 1);
            else cr.setSourceRGBA(1, 1, 1, 0.9);
            cr.fill();
        }
        cr.$dispose();
    });
    return area;
}

const PREF_ITEMS = [
    {id: 'claude', label: 'Claude Code'},
    {id: 'codex', label: 'Codex'},
    {id: 'antigravity', label: 'Antigravity'},
];

// Top bar pill: "<logo> ◎ 59%" per enabled provider, tinted amber/coral on warning/blocked.
// Quota below this (and on pace) shows only the ring in the top bar.
const CHIP_QUIET_BELOW = 50;

class PanelChip {
    // onHover(hovered) is unused now; onScroll(step) moves to the next/previous profile.
    constructor(parent, iconPath, onHover, onScroll) {
        this.box = new St.BoxLayout({style_class: 'yb-pill', y_align: Clutter.ActorAlign.CENTER,
            reactive: true, track_hover: true});
        this._pair = {outer: null, inner: null};
        const logo = new St.Icon({
            gicon: Gio.icon_new_for_string(iconPath),
            style_class: 'yb-chip-logo',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._rings = usageRings(() => this._pair);
        this._pct = new St.Label({style_class: 'yb-chip-pct', y_align: Clutter.ActorAlign.CENTER});
        for (const a of [logo, this._rings, this._pct]) this.box.add_child(a);
        this.box.connect('notify::hover', () => onHover(this.box.hover));
        this.box.connect('scroll-event', (_actor, event) => {
            const dir = event.get_scroll_direction();
            let step = 0;
            if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT) step = -1;
            else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT) step = 1;
            if (!step) return Clutter.EVENT_PROPAGATE;
            onScroll(step);
            return Clutter.EVENT_STOP;
        });
        parent.add_child(this.box);
    }

    // name: which profile the chip is showing (for the accessible name).
    update(p, enabled, {name = ''} = {}) {
        const show = enabled && !p.missing;
        this.box.visible = show;
        if (!show) return;
        const main = primaryOf(p);
        const w = worst(main);
        this._pair = ringPair(main);
        const tone = w?.tone ?? 'normal';
        this.box.style_class = tone === 'warning' ? 'yb-pill yb-pill-warn'
            : tone === 'blocked' ? 'yb-pill yb-pill-blocked' : 'yb-pill';
        const percent = !w ? '—' : Math.round(w.used) + '%';
        this._pct.text = percent;
        this._pct.style_class = 'yb-chip-pct yb-' + (w ? tone : 'dim');
        this._pct.visible = !w || tone !== 'normal' || w.used >= CHIP_QUIET_BELOW;
        const prefix = tone === 'blocked' ? 'limit reached, ' : tone === 'warning' ? 'warning, ' : '';
        this.box.accessible_name = (name ? name + ': ' : '') + prefix + percent + ' used';
        this._rings.queue_repaint();
    }
}

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extPath, openPreferences) {
        super._init(0.5, 'yotsuburn');
        this._extPath = extPath;
        this._logo = id => GLib.build_filenamev([extPath, 'icons', id + '-symbolic.svg']);

        // Top bar
        this._panel = new St.BoxLayout({style_class: 'yb-panel', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._panel);
        this._empty = new St.Label({text: 'yotsuburn —', style_class: 'yb-empty', y_align: Clutter.ActorAlign.CENTER});
        this._panel.add_child(this._empty);

        // Popup menu container
        this._tooltip = new BarTooltip();
        const rootItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'yb-menu-item',
        });
        // Main column, with settings opening as a second column beside it.
        const outer = new St.BoxLayout({style_class: 'yb-menu-outer'});
        const root = vbox('yb-menu-root');
        outer.add_child(root);
        rootItem.add_child(outer);
        this.menu.addMenuItem(rootItem);

        // Header: yotsuburn | refresh, help, settings
        const header = new St.BoxLayout({style_class: 'yb-header', x_expand: true});
        const title = new St.Label({
            text: 'yotsuburn',
            style_class: 'yb-header-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const actions = new St.BoxLayout({style_class: 'yb-header-actions', y_align: Clutter.ActorAlign.CENTER});

        this._refreshIcon = new St.Icon({
            icon_name: 'view-refresh-symbolic',
            icon_size: 13,
            pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
        });
        const refreshBtn = new St.Button({
            style_class: 'yb-icon-btn',
            child: this._refreshIcon,
            can_focus: true,
        });
        refreshBtn.connect('clicked', () => {
            this._refreshIcon.remove_all_transitions();
            this._refreshIcon.rotation_angle_z = 0;
            this._refreshIcon.ease({
                rotation_angle_z: 360,
                duration: 500,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => {
                    this._refreshIcon.rotation_angle_z = 0;
                },
            });
            this._refresh(true);
        });

        this._helpBtn = new St.Button({
            label: '?',
            style_class: 'yb-icon-btn',
            toggle_mode: true,
            can_focus: true,
        });
        this._helpBtn.connect('notify::checked', () => {
            if (this._helpBtn.checked && this._prefsBtn.checked)
                this._prefsBtn.checked = false;
            this._helpBox.visible = this._helpBtn.checked;
        });

        this._prefsBtn = new St.Button({
            style_class: 'yb-icon-btn',
            child: new St.Icon({icon_name: 'emblem-system-symbolic', icon_size: 13}),
            toggle_mode: true,
            can_focus: true,
        });
        this._prefsBtn.connect('notify::checked', () => {
            if (this._prefsBtn.checked && this._helpBtn.checked)
                this._helpBtn.checked = false;
            this._prefsBox.visible = this._prefsBtn.checked;
        });

        for (const b of [refreshBtn, this._helpBtn, this._prefsBtn]) actions.add_child(b);
        header.add_child(title);
        header.add_child(actions);
        root.add_child(header);

        // Inline collapsible help box
        this._helpBox = vbox('yb-help-box');
        this._helpBox.visible = false;
        const helpTitle = new St.Label({text: 'How to read pace bars & rings', style_class: 'yb-help-title'});
        const helpBody = new St.Label({
            style_class: 'yb-help-body',
            text: '• Shaded zone & white tick: time elapsed (safe budget).\n' +
                '• Green fill: on budget. Amber: burning past the tick (>10%).\n' +
                '• Top-bar rings: outer = 7d, inner = 5h, clockwise from 12.',
        });
        helpBody.clutter_text.line_wrap = true;
        this._helpBox.add_child(helpTitle);
        this._helpBox.add_child(helpBody);
        root.add_child(this._helpBox);

        // Settings drawer: one card per provider (toggle in the header, accounts below),
        // mirroring the provider cards, and the prefs file path as a dim footer.
        this._prefsBox = vbox('yb-prefs-box');
        this._prefsBox.visible = false;
        this._prefsBox.add_child(new St.Label({text: 'Settings', style_class: 'yb-header-title yb-prefs-heading'}));
        this._prefState = {claude: true, codex: true, antigravity: true};
        this._panelState = {box: 'right', index: 0};
        this._effectivePanel = {box: 'right', index: 0, maxIndex: 0};
        this._pendingSaves = 0;
        this._prefsChain = Promise.resolve();
        this._menuIdleId = 0;
        this._prefSwitches = {};
        this._profileBoxes = {};
        this._setRefresh = {};
        this._profileSignatures = {};
        this._profileMessages = {};
        for (const item of PREF_ITEMS) {
            const card = vbox('yb-set-card');
            const head = new St.BoxLayout({style_class: 'yb-set-head', x_expand: true});
            head.add_child(new St.Icon({
                gicon: Gio.icon_new_for_string(this._logo(item.id)),
                style_class: 'yb-card-icon yb-icon-' + item.id,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            head.add_child(new St.Label({text: item.label, style_class: 'yb-card-title', x_expand: true,
                y_align: Clutter.ActorAlign.CENTER}));
            const refresh = new St.Button({label: '↻', style_class: 'yb-set-link', can_focus: true,
                visible: false, accessible_name: 'Refresh quota'});
            head.add_child(refresh);
            this._setRefresh[item.id] = refresh;
            const sw = pillSwitch(() => this._prefState[item.id]);
            const toggle = new St.Button({child: sw, style_class: 'yb-set-toggle', can_focus: true,
                accessible_name: 'Show ' + item.label});
            toggle.connect('clicked', () => {
                const next = {...this._prefState, [item.id]: !this._prefState[item.id]};
                this._prefState = next;
                this._updatePrefs(prefs => {
                    prefs.providers[item.id] = next[item.id];
                });
            });
            head.add_child(toggle);
            this._prefSwitches[item.id] = sw;
            card.add_child(head);
            this._profileBoxes[item.id] = vbox('yb-set-accounts');
            card.add_child(this._profileBoxes[item.id]);
            this._prefsBox.add_child(card);
        }
        const posCard = vbox('yb-set-card');
        const boxRow = new St.BoxLayout({style_class: 'yb-set-row', x_expand: true});
        boxRow.add_child(new St.Label({text: 'Top bar', style_class: 'yb-card-title', x_expand: true,
            y_align: Clutter.ActorAlign.CENTER}));
        const boxGroup = new St.BoxLayout({style_class: 'yb-pos-group', y_align: Clutter.ActorAlign.CENTER});
        this._posBoxBtns = {};
        const boxLabels = {left: 'Left', center: 'Center', right: 'Right'};
        for (const box of PANEL_BOXES) {
            const btn = new St.Button({label: boxLabels[box], style_class: 'yb-pos-btn', can_focus: true,
                accessible_name: 'Top bar ' + box});
            btn.connect('clicked', () => this._setPanelPosition(box, this._effectivePanel.index));
            boxGroup.add_child(btn);
            this._posBoxBtns[box] = btn;
        }
        boxRow.add_child(boxGroup);
        posCard.add_child(boxRow);

        const orderRow = new St.BoxLayout({style_class: 'yb-set-row', x_expand: true});
        orderRow.add_child(new St.Label({text: 'Position', style_class: 'yb-set-name', x_expand: true,
            y_align: Clutter.ActorAlign.CENTER}));
        const stepper = new St.BoxLayout({style_class: 'yb-pos-stepper', y_align: Clutter.ActorAlign.CENTER});
        this._posPrev = new St.Button({label: '←', style_class: 'yb-icon-btn yb-pos-step', can_focus: true,
            accessible_name: 'Move pill left'});
        this._posPrev.connect('clicked', () =>
            this._setPanelPosition(this._effectivePanel.box, Math.max(0, this._effectivePanel.index - 1)));
        this._posVal = new St.Label({text: '0', style_class: 'yb-pos-val', y_align: Clutter.ActorAlign.CENTER});
        this._posNext = new St.Button({label: '→', style_class: 'yb-icon-btn yb-pos-step', can_focus: true,
            accessible_name: 'Move pill right'});
        this._posNext.connect('clicked', () =>
            this._setPanelPosition(this._effectivePanel.box, this._effectivePanel.index + 1));
        for (const w of [this._posPrev, this._posVal, this._posNext]) stepper.add_child(w);
        orderRow.add_child(stepper);
        posCard.add_child(orderRow);
        this._prefsBox.add_child(posCard);
        const picture = new St.Button({label: 'Notification picture…', style_class: 'yb-set-link',
            can_focus: true, x_align: Clutter.ActorAlign.START});
        picture.connect('clicked', () => {
            this.menu.close();
            openPreferences();
        });
        const test = new St.Button({label: 'Test notification', style_class: 'yb-set-link',
            can_focus: true, x_align: Clutter.ActorAlign.START});
        test.connect('clicked', () => {
            this.menu.close();
            testNotification();
        });
        this._prefsBox.add_child(picture);
        this._prefsBox.add_child(test);
        const displayPrefsPath = PREFS_PATH.startsWith(HOME)
            ? '~' + PREFS_PATH.slice(HOME.length) : PREFS_PATH;
        this._prefsBox.add_child(new St.Label({text: displayPrefsPath, style_class: 'yb-prefs-path',
            x_align: Clutter.ActorAlign.CENTER}));
        outer.add_child(this._prefsBox);
        this._profileBusy = false;
        this._profileCancellable = new Gio.Cancellable();
        this._ioCancellable = new Gio.Cancellable();

        // Provider cards
        this._cardsWrap = vbox('yb-cards');
        root.add_child(this._cardsWrap);
        this._accounts = [];

        // Idle / unconfigured hint footer
        this._idleLabel = new St.Label({style_class: 'yb-idle', visible: false});
        this._idleLabel.clutter_text.line_wrap = true;
        root.add_child(this._idleLabel);

        // Sources & watchers
        this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._monitors = [];

        try {
            GLib.mkdir_with_parents(PREFS_DIR, 0o755);
            const prefsMonitor = Gio.File.new_for_path(PREFS_DIR)
                .monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitors.push({
                monitor: prefsMonitor,
                id: prefsMonitor.connect('changed', () => this._refresh()),
            });
        } catch (e) {
            console.error(e, 'yotsuburn: monitor prefs directory');
        }

        this.menu.connect('open-state-changed', (_m, isOpen) => {
            if (isOpen) {
                this._refresh();
            } else {
                this._tooltip.hide();
                this._helpBtn.checked = false;
                this._helpBox.visible = false;
                this._prefsBtn.checked = false;
                this._prefsBox.visible = false;
            }
        });

        this._rotation = {};
        this._chipHovered = false;
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._refresh();
    }

    // One card per provider: header on top, account rows stacked inside it.
    _group(id) {
        this._groups ??= {};
        if (!this._groups[id]) {
            const box = vbox('yb-group');
            const head = new St.BoxLayout({style_class: 'yb-group-head', x_expand: true});
            head.add_child(new St.Icon({gicon: Gio.icon_new_for_string(this._logo(id)),
                style_class: 'yb-card-icon yb-group-icon yb-icon-' + id, y_align: Clutter.ActorAlign.CENTER}));
            const label = new St.Label({style_class: 'yb-card-title yb-group-title', x_expand: true,
                y_align: Clutter.ActorAlign.CENTER});
            const hint = new St.Label({style_class: 'yb-switch-hint', y_align: Clutter.ActorAlign.CENTER,
                visible: false});
            head.add_child(label);
            head.add_child(hint);
            const rows = vbox('yb-group-rows');
            box.add_child(head);
            box.add_child(rows);
            box.visible = false;
            this._cardsWrap.add_child(box);
            this._groups[id] = {box, label, hint, rows};
        }
        return this._groups[id];
    }

    _isManaged(acc) {
        const kind = PROFILE_KINDS.find(k => k.id === acc.id);
        return Boolean(kind && acc.name && acc.path.startsWith(kind.root + '/'));
    }

    _clearAccounts() {
        for (const {monitor, card, chip} of this._accounts) {
            monitor?.cancel();
            card.box.destroy();
            chip.box.destroy();
        }
        this._accounts = [];
    }

    _resetProfileViews() {
        this._profileSignatures = {};
    }

    _profileCommand(kind, args) {
        if (this._profileBusy) return;
        this._profileBusy = true;
        this._profileMessages[kind.id] = 'Working…';
        this._resetProfileViews();
        this._refresh();
        const done = message => {
            this._profileBusy = false;
            this._profileMessages[kind.id] = message;
            this._resetProfileViews();
            this._refresh();
        };
        try {
            const process = Gio.Subprocess.new([
                'python3', GLib.build_filenamev([this._extPath, 'scripts', 'yotsu']),
                '--root', kind.root, kind.cli, ...args,
            ], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            process.communicate_utf8_async(null, this._profileCancellable, (proc, result) => {
                let message;
                try {
                    const [, stdout, stderr] = proc.communicate_utf8_finish(result);
                    message = proc.get_successful() ? stdout.trim() : (stderr.trim() || 'Account action failed.');
                } catch (e) {
                    message = e.message;
                }
                if (!this._destroyed) done(message);
            });
        } catch (e) {
            done(e.message);
        }
    }

    _syncProfiles(kind, enabled, state) {
        const box = this._profileBoxes[kind.id];
        box.visible = enabled;
        const obj = state.obj ?? {active: null, accounts: {}};
        const entries = Object.entries(obj.accounts ?? {}).filter(([name]) =>
            /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(name));
        this._activeProfile ??= {};
        this._activeProfile[kind.id] = typeof obj.active === 'string' ? obj.active : null;
        const message = this._profileMessages[kind.id] ?? '';
        const command = args => this._profileCommand(kind, args);
        const refresh = this._setRefresh[kind.id];
        if (kind.refreshable && !refresh._wired) {
            refresh.connect('clicked', () => command(['quota']));
            refresh._wired = true;
        }
        refresh.visible = Boolean(kind.refreshable && enabled && entries.length);
        refresh.reactive = !this._profileBusy;
        const signature = JSON.stringify([obj, this._profileBusy, message]);
        if (signature !== this._profileSignatures[kind.id]) {
            box.destroy_all_children();
            const button = (parent, label, action, styleClass, accessibleName = null) => {
                const btn = new St.Button({label, style_class: styleClass, can_focus: true,
                    reactive: !this._profileBusy, y_align: Clutter.ActorAlign.CENTER});
                if (accessibleName) btn.accessible_name = accessibleName;
                btn.connect('clicked', action);
                parent.add_child(btn);
                return btn;
            };
            // Inline rename: the name becomes an entry; Enter saves, Esc or leaving it cancels.
            const startRename = (row, label, name) => {
                const entry = new St.Entry({text: name, style_class: 'yb-set-entry', x_expand: true,
                    can_focus: true, y_align: Clutter.ActorAlign.CENTER});
                label.visible = false;
                row.insert_child_above(entry, label);
                let finished = false;
                const finish = save => {
                    if (finished) return;
                    finished = true;
                    const next = entry.get_text().trim();
                    entry.destroy();
                    label.visible = true;
                    if (save && next && next !== name) command(['rename', name, next]);
                };
                entry.clutter_text.connect('activate', () => finish(true));
                entry.clutter_text.connect('key-press-event', (_a, event) => {
                    if (event.get_key_symbol() !== Clutter.KEY_Escape) return Clutter.EVENT_PROPAGATE;
                    finish(false);
                    return Clutter.EVENT_STOP;
                });
                entry.clutter_text.connect('key-focus-out', () => finish(false));
                entry.grab_key_focus();
                entry.clutter_text.set_selection(0, -1);
            };
            const accountRow = (name, isActive, managed) => {
                const row = new St.BoxLayout({style_class: 'yb-set-row', x_expand: true,
                    reactive: true, track_hover: true});
                const label = new St.Label({text: name, x_expand: true, y_align: Clutter.ActorAlign.CENTER,
                    style_class: 'yb-set-name' + (isActive ? ' yb-set-name-active' : '')});
                row.add_child(label);
                if (isActive)
                    row.add_child(new St.Label({text: '● active', style_class: 'yb-set-active',
                        y_align: Clutter.ActorAlign.CENTER}));
                else if (managed)
                    button(row, 'Use', () => command(['use', name]), 'yb-set-link', 'Use ' + name);
                if (managed) {
                    // Rename and remove only appear on hover, away from Use.
                    const rn = button(row, 'Rename', () => startRename(row, label, name),
                        'yb-set-link', 'Rename ' + name);
                    const rm = button(row, '×', () => command(['terminal', 'remove', name]),
                        'yb-set-link yb-set-remove', 'Remove ' + name);
                    const hoverOnly = [rn, rm];
                    for (const b of hoverOnly) b.opacity = 0;
                    row.connect('notify::hover', () => {
                        for (const b of hoverOnly) b.opacity = row.hover ? 255 : 0;
                    });
                }
                box.add_child(row);
            };
            // Claude and Codex keep their own default account; it is active when no profile is.
            if (kind.id !== 'antigravity')
                accountRow('default', !entries.some(([n]) => n === obj.active), false);
            for (const [name, meta] of entries) {
                accountRow(name, obj.active === name, true);
                if (meta?.error) {
                    const error = new St.Label({text: name + ': ' + meta.error, style_class: 'yb-idle'});
                    error.clutter_text.line_wrap = true;
                    box.add_child(error);
                }
            }
            const links = new St.BoxLayout({style_class: 'yb-set-links'});
            button(links, '+ Add account', () => command(['terminal', 'add']), 'yb-set-link');
            if (kind.importable) {
                links.add_child(new St.Label({text: '·', style_class: 'yb-set-sep',
                    y_align: Clutter.ActorAlign.CENTER}));
                button(links, 'Import current', () => {
                    let name = 'imported';
                    for (let suffix = 2; Object.hasOwn(obj.accounts ?? {}, name); suffix++)
                        name = 'imported-' + suffix;
                    command(['import-current', name]);
                }, 'yb-set-link', 'Import current account');
            }
            box.add_child(links);
            const statusText = message || (state.error ? 'Cannot read account state.' : '');
            if (statusText) {
                const label = new St.Label({text: statusText, style_class: 'yb-idle'});
                label.clutter_text.line_wrap = true;
                box.add_child(label);
            }
            this._profileSignatures[kind.id] = signature;
        }
        return entries.map(([name]) => ({
            name,
            path: GLib.build_filenamev([kind.root, 'profiles', name, kind.source]),
        }));
    }

    _syncAccounts(accounts) {
        const signature = JSON.stringify(accounts);
        if (this._accountSignature === signature) return;
        this._tooltip.hide();
        this._clearAccounts();
        for (const {id} of PREF_ITEMS) {
            const entries = accounts[id] ?? [{name: '', path: DEFAULT_PATHS[id]}];
            for (const {name, path} of entries) {
                const file = Gio.File.new_for_path(path.startsWith('~/')
                    ? GLib.build_filenamev([HOME, path.slice(2)]) : path);
                const codex = id === 'codex' ? new CodexSource(file) : null;
                let monitor = null;
                if (!codex) {
                    try {
                        monitor = file.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
                        monitor.connect('changed', () => this._refresh());
                    } catch {
                        // The periodic refresh also picks up newly created profile paths.
                    }
                }
                const icon = this._logo(id);
                const card = new ProviderCard(this._group(id).rows, id, icon, this._tooltip);
                const chip = new PanelChip(this._panel, icon,
                    hovered => {
                        this._chipHovered = hovered;
                    },
                    step => {
                        this._rotation[id] = (this._rotation[id] ?? 0) + step;
                        this._refresh();
                    });
                this._accounts.push({id, name, path, file, codex, monitor, card, chip});
            }
        }
        this._accountSignature = signature;
    }

    _updatePrefs(mutator) {
        this._pendingSaves++;
        this._prefsChain = this._prefsChain.then(async () => {
            const prefs = await loadPrefsAsync(this._extPath, PREFS_PATH, this._ioCancellable);
            mutator(prefs);
            await savePrefsAsync(prefs, PREFS_PATH, this._ioCancellable);
        }).catch(e => {
            if (!isCancelled(e)) console.error(e, 'yotsuburn: save prefs');
        }).finally(() => {
            this._pendingSaves = Math.max(0, this._pendingSaves - 1);
            if (!this._destroyed) this._refresh();
        });
    }

    _scheduleMenuSync(reopen, wasPrefs, wasHelp) {
        if (this._menuIdleId) GLib.source_remove(this._menuIdleId);
        this._menuIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._menuIdleId = 0;
            if (this._destroyed || !this.mapped) return GLib.SOURCE_REMOVE;
            if (reopen && !this.menu.isOpen) {
                this.menu.open(false);
                if (wasPrefs) this._prefsBtn.checked = true;
                if (wasHelp) this._helpBtn.checked = true;
            } else if (this.menu?.isOpen) {
                this.menu.actor?.queue_relayout();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyPanelPosition({box, index}) {
        const targetBox = {
            left: Main.panel._leftBox,
            center: Main.panel._centerBox,
            right: Main.panel._rightBox,
        }[box];
        const container = this.container;
        const parent = container?.get_parent?.();
        if (!targetBox || !container || !parent)
            return {box: 'right', index: 0, maxIndex: 0};

        if (parent === targetBox) {
            const maxIndex = Math.max(0, targetBox.get_n_children() - 1);
            const targetIndex = Math.max(0, Math.min(index, maxIndex));
            const currentIndex = targetBox.get_children().indexOf(container);
            if (currentIndex !== targetIndex) {
                targetBox.set_child_at_index(container, targetIndex);
                if (this.menu?.isOpen)
                    this._scheduleMenuSync(false, false, false);
            }
            return {box, index: targetIndex, maxIndex};
        }

        const wasOpen = this.menu?.isOpen ?? false;
        const wasPrefs = this._prefsBtn?.checked ?? false;
        const wasHelp = this._helpBtn?.checked ?? false;

        parent.remove_child(container);
        const maxIndex = targetBox.get_n_children();
        const targetIndex = Math.max(0, Math.min(index, maxIndex));
        targetBox.insert_child_at_index(container, targetIndex);

        if (wasOpen)
            this._scheduleMenuSync(true, wasPrefs, wasHelp);
        return {box, index: targetIndex, maxIndex};
    }

    _syncPanelPosition(panel) {
        const effective = this._applyPanelPosition(panel);
        this._effectivePanel = effective;
        for (const box of PANEL_BOXES) {
            const btn = this._posBoxBtns?.[box];
            if (!btn) continue;
            if (box === effective.box) btn.add_style_class_name('yb-pos-btn-active');
            else btn.remove_style_class_name('yb-pos-btn-active');
        }
        if (this._posVal)
            this._posVal.text = String(effective.index);
        const setStepEnabled = (btn, enabled) => {
            if (!btn) return;
            btn.reactive = enabled;
            btn.can_focus = enabled;
            btn.opacity = enabled ? 255 : 90;
        };
        setStepEnabled(this._posPrev, effective.index > 0);
        setStepEnabled(this._posNext, effective.index < effective.maxIndex);
        return effective;
    }

    _setPanelPosition(box, index) {
        const effective = this._syncPanelPosition({box, index});
        this._panelState = {box: effective.box, index: effective.index};
        this._updatePrefs(prefs => {
            prefs.panel = {...this._panelState};
        });
    }

    // Refreshes never overlap: a request while one runs is coalesced into one more pass after it.
    _refresh(force = false) {
        if (this._destroyed) return;
        this._refreshForce ||= force;
        if (this._refreshing) {
            this._refreshPending = true;
            return;
        }
        this._refreshing = true;
        this._runRefresh().catch(e => {
            if (!isCancelled(e)) console.error(e, 'yotsuburn: refresh');
        }).finally(() => {
            this._refreshing = false;
            if (this._refreshPending && !this._destroyed) {
                this._refreshPending = false;
                this._refresh();
            }
        });
    }

    async _runRefresh() {
        const force = this._refreshForce;
        this._refreshForce = false;
        const io = this._ioCancellable;
        const now = Math.floor(Date.now() / 1000);
        const clock = this._settings.get_string('clock-format') === '12h';
        const [prefs, ...states] = await Promise.all([
            loadPrefsAsync(this._extPath, PREFS_PATH, io),
            ...PROFILE_KINDS.map(kind => readJson(
                Gio.File.new_for_path(GLib.build_filenamev([kind.root, 'state.json'])), now, io)),
        ]);
        if (this._destroyed) return;
        if (this._pendingSaves === 0) {
            this._prefState = {...prefs.providers};
            this._panelState = {...prefs.panel};
        }
        const en = this._prefState;
        for (const id of ['claude', 'codex', 'antigravity'])
            this._prefSwitches[id]?.queue_repaint();
        this._syncPanelPosition(this._panelState);

        // Cards come from added profiles (or prefs.json). Claude and Codex fall back to
        // their default ~/.claude / ~/.codex account while no profile is added.
        const accounts = {...prefs.accounts};
        for (const [i, kind] of PROFILE_KINDS.entries()) {
            const managed = this._syncProfiles(kind, en[kind.id], states[i]);
            if (kind.id === 'antigravity') {
                accounts.antigravity ??= managed;
                continue;
            }
            const base = accounts[kind.id] ??
                (managed.length ? [] : [{name: '', path: DEFAULT_PATHS[kind.id]}]);
            accounts[kind.id] = [...base, ...managed.filter(m => !base.some(b => b.path === m.path))];
        }
        this._syncAccounts(accounts);

        const pending = [];
        for (const acc of this._accounts) {
            if (force) acc.codex?.clearCache();
            if (!en[acc.id]) {
                acc.card.box.visible = false;
                acc.chip.box.visible = false;
                continue;
            }
            pending.push(acc);
        }
        const loaded = await Promise.all(pending.map(async acc => ({
            acc,
            p: acc.codex ? await acc.codex.load(now, io)
                : acc.id === 'claude' ? await loadClaude(acc.file, now, io) : await loadAgy(acc.file, now, io),
        })));
        // Cards may have been rebuilt or torn down while the reads were in flight.
        if (this._destroyed || loaded.some(({acc}) => !this._accounts.includes(acc))) return;
        this._notifier ??= new ResetNotifier();
        this._notifier.update(loaded.map(({acc, p}) => ({
            key: acc.id + '|' + acc.path,
            name: PROFILE_KINDS.find(k => k.id === acc.id).cli + ' · ' + (acc.name || 'default'),
            p,
        })), now);

        // Accounts per provider, most usable first: active, then fine < warning < blocked, then least used.
        // Blocked accounts instead go by which is usable again first.
        const candidates = new Map();
        for (const item of loaded) {
            // Managed profiles stay selectable before their first report.
            if (item.p.missing && !this._isManaged(item.acc)) continue;
            if (!candidates.has(item.acc.id)) candidates.set(item.acc.id, []);
            candidates.get(item.acc.id).push(item);
        }
        const rank = x => ({blocked: 2, warning: 1}[worst(primaryOf(x.p))?.tone] ?? 0);
        const used = x => worst(primaryOf(x.p))?.used ?? 0;
        const unblockAt = x => (x.p.missing ? null : backAt(primaryOf(x.p).windows)) ?? 0;
        const isActive = new Map();
        const best = new Map();
        for (const [id, list] of candidates) {
            const name = this._activeProfile?.[id] ?? null;
            const act = list.find(x => name && x.acc.name === name && this._isManaged(x.acc))
                ?? list.find(x => !this._isManaged(x.acc)) ?? (list.length === 1 ? list[0] : null);
            if (act) isActive.set(act, true);
            list.sort((a, b) => (isActive.get(b) ? 1 : 0) - (isActive.get(a) ? 1 : 0) ||
                a.p.missing - b.p.missing || rank(a) - rank(b) ||
                unblockAt(a) - unblockAt(b) || used(a) - used(b));
            // When the active account is limited, point at the best other one.
            if (act && rank(act) > 0) {
                const alt = list.filter(x => x !== act && !x.p.missing && rank(x) < rank(act))
                    .sort((a, b) => rank(a) - rank(b) || used(a) - used(b))[0];
                if (alt) best.set(id, alt);
            }
        }
        // Top-bar chip: the active account, or the suggested one when the active is blocked.
        // Scrolling the chip browses the others.
        const chipOwner = new Map();
        for (const [id, all] of candidates) {
            // The chip needs numbers, so it only cycles through accounts with a report.
            const list = all.filter(x => !x.p.missing);
            if (!list.length) continue;
            const act = list.find(x => isActive.get(x));
            const alt = best.get(id);
            const base = act && rank(act) === 2 && alt ? alt : act ?? list[0];
            const n = list.length;
            const i = list.indexOf(base) + (this._rotation[id] ?? 0);
            chipOwner.set(id, list[((i % n) + n) % n]);
        }

        const active = [];
        for (const item of loaded) {
            const {acc, p} = item;
            const group = candidates.get(acc.id) ?? [];
            // Title = provider; subtitle = which account (and plan for Antigravity).
            const account = acc.name || (p.email ? p.email.split('@')[0] : 'default');
            p.account = account;
            p.subtitle = [account, acc.id === 'antigravity' ? p.planTier : ''].filter(Boolean).join(' · ');
            active.push(p);
            const kind = PROFILE_KINDS.find(k => k.id === acc.id);
            const managed = this._isManaged(acc);
            acc.card.update(p, true, now, clock, managed);
            const act = isActive.get(item) === true;
            acc.card.setProfile({
                active: act,
                markActive: act && group.length > 1,
                onUse: managed ? () => this._profileCommand(kind, ['use', acc.name]) : null,
                onOpen: managed ? () => this._profileCommand(kind, ['terminal', 'run', acc.name]) : null,
            });
            if (chipOwner.get(acc.id) === item) {
                const label = acc.name || (p.email ? p.email.split('@')[0] : 'default');
                acc.chip.update(p, true, {name: label});
            }
            else
                acc.chip.box.visible = false;
        }

        // Provider cards: most urgent provider first; accounts inside in the order above.
        const order = id => PREF_ITEMS.findIndex(x => x.id === id);
        const providerSeverity = new Map();
        for (const {id, card} of this._accounts) {
            if (card.box.visible)
                providerSeverity.set(id, Math.max(providerSeverity.get(id) ?? 0, card.severity));
        }
        const pos = acc => (candidates.get(acc.id) ?? []).findIndex(x => x.acc === acc);
        const sorted = [...this._accounts].sort((a, b) =>
            (providerSeverity.get(b.id) ?? 0) - (providerSeverity.get(a.id) ?? 0) ||
            order(a.id) - order(b.id) || pos(a) - pos(b));
        // Providers in order of urgency; inside each provider card, accounts likewise.
        let gi = 0;
        let firstShown = false;
        const rowIndex = {};
        for (const {id, card} of sorted) {
            const g = this._group(id);
            // A blocked account among several sinks to the bottom, dimmed.
            card.box.opacity = card.severity === 2 && (candidates.get(id) ?? []).length > 1 ? 150 : 255;
            const group = candidates.get(id) ?? [];
            if (!(id in rowIndex)) {
                rowIndex[id] = 0;
                g.box.visible = Boolean(en[id]) && group.length > 0;
                if (g.box.visible) {
                    const plans = [...new Set(group.map(x => x.p.planTier).filter(Boolean))];
                    g.label.text = group[0].p.title + (plans.length === 1 ? ' · ' + plans[0] : '');
                    const alt = best.get(id);
                    g.hint.text = alt ? `→ ${alt.p.account} (${Math.round(used(alt))}%)` : '';
                    g.hint.visible = Boolean(alt);
                }
                this._cardsWrap.set_child_at_index(g.box, gi++);
                // The first visible provider has no separator line above it.
                if (g.box.visible && !firstShown) {
                    firstShown = true;
                    g.box.add_style_class_name('yb-group-first');
                } else {
                    g.box.remove_style_class_name('yb-group-first');
                }
            }
            g.rows.set_child_at_index(card.box, rowIndex[id]++);
        }

        const anyVisible = active.some(p => !p.missing);
        this._empty.visible = !anyVisible;
        this._empty.text = active.length === 0 ? 'yotsuburn' : 'yotsuburn —';

        const anyEnabled = PREF_ITEMS.some(({id}) => Boolean(en[id]));
        if (!anyEnabled) {
            this._idleLabel.text = 'No coding agents enabled · click ⚙ to select providers.';
            this._idleLabel.visible = true;
        } else if (active.length === 0) {
            this._idleLabel.text = 'No accounts configured · click ⚙ to add or import an account.';
            this._idleLabel.visible = true;
        } else {
            // Managed profiles without a report already have their own card.
            const idle = loaded.filter(x => x.p.missing && !this._isManaged(x.acc)).map(x => x.p);
            this._idleLabel.text = idle.map(p => p.title + (p.subtitle ? ' (' + p.subtitle + ')' : '') + ': ' +
                (p.error ?? 'no report yet') + ' — ' + p.hint).join('\n');
            this._idleLabel.visible = idle.length > 0;
        }

        this.accessible_name = active.filter(p => !p.missing).map(p => p.title + ': ' +
            p.windows.map(w => w.tag + ' ' + (w.state === 'known' ? Math.round(w.used) + '% used' : 'unknown')).join(', '))
            .join('. ') || 'yotsuburn';
    }

    destroy() {
        this._destroyed = true;
        this._profileCancellable?.cancel();
        this._ioCancellable?.cancel();
        if (this._timer) GLib.source_remove(this._timer);
        this._timer = 0;
        if (this._menuIdleId) GLib.source_remove(this._menuIdleId);
        this._menuIdleId = 0;
        for (const {monitor, id} of this._monitors ?? []) {
            monitor.disconnect(id);
            monitor.cancel();
        }
        this._monitors = [];
        this._clearAccounts();
        this._tooltip?.destroy();
        this._tooltip = null;
        super.destroy();
    }
});

export default class YotsuburnExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this.path, () => this.openPreferences());
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
