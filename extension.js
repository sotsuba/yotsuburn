import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    MIN, HOUR, DAY, TONE_RGB,
    duration, resetText, spanTag, parseIsoUnix,
    analyse, worst, ringPair, alertFor, tooltipFor,
} from './pace.js';
import {loadPrefs, savePrefs, PREFS_DIR, PREFS_PATH} from './prefs-store.js';

const HOME = GLib.get_home_dir();
const CLAUDE_CACHE = GLib.build_filenamev([HOME, '.cache', 'claude-quota.json']);
const AGY_CACHE = GLib.build_filenamev([HOME, '.cache', 'antigravity-quota.json']);
const CODEX_SESSIONS = GLib.build_filenamev([HOME, '.codex', 'sessions']);
const TAIL_BYTES = 256 * 1024; // Codex rollout files grow to MBs; the latest event is at the end

const AGY_TAGS = {
    'gemini-5h': ['Gemini 5h', 0, 'primary'],
    'gemini-weekly': ['Gemini 7d', 1, 'primary'],
    '3p-5h': ['3P 5h', 2, '3p'],
    '3p-weekly': ['3P 7d', 3, '3p'],
};

// ---------- sources ----------

function readJson(file, now) {
    try {
        const [, bytes] = file.load_contents(null);
        const obj = JSON.parse(new TextDecoder().decode(bytes));
        if (!obj || typeof obj !== 'object' || Array.isArray(obj))
            return {missing: false, error: 'Unreadable report'};
        const mtime = file.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null)
            .get_modification_date_time().to_unix();
        return {obj, mtime: Math.min(now, mtime)};
    } catch (e) {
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
    p.missing = p.windows.length === 0;
    return p;
}

function loadClaude(file, now) {
    const r = readJson(file, now);
    const data = r.obj ? {obj: r.obj, reportedAt: r.mtime} : r;
    return provider('claude', 'Claude', 'Claude Code', 'send a message in Claude Code', data, now, ({obj}) =>
        [['five_hour', '5h window', 5 * HOUR, 0], ['seven_day', '7d window', 7 * DAY, 1]]
            .filter(([k]) => obj[k])
            .map(([k, tag, span, order]) => ({
                key: k, tag, span, order, group: 'primary',
                used: obj[k].used_percentage, reset: obj[k].resets_at,
            })));
}

function loadAgy(file, now) {
    const r = readJson(file, now);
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
                    const [tag, order, group] = AGY_TAGS[key] ?? [key, 100, /^3p/i.test(key) ? '3p' : 'primary'];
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
    if (typeof r.obj?.plan_tier === 'string' && r.obj.plan_tier)
        p.title += ' · ' + r.obj.plan_tier;
    return p;
}

function childDirs(dir) {
    const names = [];
    try {
        const en = dir.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
        let info;
        while ((info = en.next_file(null)) !== null) {
            if (info.get_file_type() === Gio.FileType.DIRECTORY) names.push(info.get_name());
        }
        en.close(null);
    } catch {
        // missing dir: no sessions yet
    }
    return names.sort().reverse().map(n => dir.get_child(n));
}

// Newest rollout files from the two most recent day folders (a session can span midnight).
function newestCodexFiles(root) {
    const days = [];
    outer:
    for (const y of childDirs(root)) {
        for (const m of childDirs(y)) {
            for (const d of childDirs(m)) {
                days.push(d);
                if (days.length >= 2) break outer;
            }
        }
    }
    const files = [];
    for (const day of days) {
        try {
            const en = day.enumerate_children('standard::name,standard::size,time::modified',
                Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = en.next_file(null)) !== null) {
                if (info.get_name().endsWith('.jsonl')) {
                    files.push({
                        file: day.get_child(info.get_name()),
                        size: info.get_size(),
                        mtime: info.get_modification_date_time().to_unix(),
                    });
                }
            }
            en.close(null);
        } catch {
            // unreadable day dir
        }
    }
    return files.sort((a, b) => b.mtime - a.mtime).slice(0, 4);
}

function readTail(file, size) {
    const stream = file.read(null);
    try {
        if (size > TAIL_BYTES) stream.seek(size - TAIL_BYTES, GLib.SeekType.SET, null);
        const chunks = [];
        let total = 0;
        for (;;) {
            const b = stream.read_bytes(TAIL_BYTES, null);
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
        stream.close(null);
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
    constructor() {
        this._root = Gio.File.new_for_path(CODEX_SESSIONS);
        this._cache = new Map(); // path -> {mtime, size, hit}
    }

    clearCache() {
        this._cache.clear();
    }

    load(now) {
        let data = {missing: true};
        for (const f of newestCodexFiles(this._root)) {
            const path = f.file.get_path();
            let c = this._cache.get(path);
            if (!c || c.mtime !== f.mtime || c.size !== f.size) {
                let hit = null;
                try {
                    hit = lastCodexLimits(readTail(f.file, f.size));
                } catch {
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
                if (hover) this._tooltip.show(actor, tooltipFor(this._w, this._now));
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
        this._tag.text = w.tag;
        this._pct.text = w.state === 'known' ? Math.round(w.used) + '%'
            : w.state === 'amount' ? w.amount + ' left' : '—';
        this._pct.style_class = 'yb-pct yb-' + w.tone;
        this._reset.text = resetText(w.reset, now, clock);
        const dimmed = w.state === 'elapsed' || (dimZero && w.state === 'known' && w.used === 0);
        this.box.opacity = dimmed ? 145 : 255;
        this._bar.queue_repaint();
    }
}

class ProviderCard {
    constructor(parent, id, iconPath, tooltip) {
        this._tooltip = tooltip;
        this._expanded3p = false;
        this._primarySig = '';
        this._extraSig = '';
        this._primaryRows = [];
        this._extraRows = [];

        this.box = vbox('yb-card');
        parent.add_child(this.box);

        // Header: colored symbolic logo + service name | sync age
        const head = new St.BoxLayout({style_class: 'yb-card-head', x_expand: true});
        const nameBox = new St.BoxLayout({style_class: 'yb-card-name', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        const icon = new St.Icon({
            gicon: Gio.icon_new_for_string(iconPath),
            style_class: 'yb-card-icon yb-icon-' + id,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title = new St.Label({style_class: 'yb-card-title', y_align: Clutter.ActorAlign.CENTER});
        nameBox.add_child(icon);
        nameBox.add_child(this._title);
        this._age = new St.Label({style_class: 'yb-sync', y_align: Clutter.ActorAlign.CENTER});
        head.add_child(nameBox);
        head.add_child(this._age);
        this.box.add_child(head);

        // Primary rows
        this._primaryBox = vbox('yb-rows');
        this.box.add_child(this._primaryBox);

        // Alert banner (Option C)
        this._alert = new St.BoxLayout({style_class: 'yb-alert-warn', x_expand: true, visible: false});
        this._alertIcon = new St.Label({text: '⚠', style_class: 'yb-alert-icon', y_align: Clutter.ActorAlign.CENTER});
        this._alertText = new St.Label({style_class: 'yb-alert-text', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._alertText.clutter_text.line_wrap = true;
        this._alert.add_child(this._alertIcon);
        this._alert.add_child(this._alertText);
        this.box.add_child(this._alert);

        // Collapsible 3P accordion (Antigravity)
        this._accordionWrap = vbox('yb-accordion-wrap');
        this._accordionWrap.visible = false;
        this._accordionBtn = new St.Button({
            style_class: 'yb-accordion-btn',
            x_expand: true,
            x_align: Clutter.ActorAlign.FILL,
            can_focus: true,
        });
        this._accordionLabel = new St.Label({
            style_class: 'yb-accordion-label',
            x_align: Clutter.ActorAlign.START,
            x_expand: true,
        });
        this._accordionBtn.set_child(this._accordionLabel);
        this._accordionBox = vbox('yb-accordion-box');
        this._accordionBox.visible = false;
        this._accordionBtn.connect('clicked', () => {
            this._expanded3p = !this._expanded3p;
            this._accordionBox.visible = this._expanded3p;
            this._updateAccordionLabel();
        });
        this._accordionWrap.add_child(this._accordionBtn);
        this._accordionWrap.add_child(this._accordionBox);
        this.box.add_child(this._accordionWrap);
        this._lastExtra = [];
    }

    _syncRows(container, windows, existing, prevSig) {
        const sig = windows.map(w => w.key).join('|');
        if (sig === prevSig) return {rows: existing, sig};
        container.destroy_all_children();
        const rows = windows.map(() => new WindowRow(this._tooltip));
        for (const r of rows) container.add_child(r.box);
        return {rows, sig};
    }

    _updateAccordionLabel() {
        const arrow = this._expanded3p ? '▾' : '▸';
        const w = worst({windows: this._lastExtra});
        let summary = '0% used';
        let toneCls = '';
        if (w) {
            if (w.tone === 'blocked') {
                summary = 'full';
                toneCls = ' yb-blocked';
            } else if (w.used > 0) {
                summary = Math.round(w.used) + '% used';
                if (w.tone === 'warning') toneCls = ' yb-warning';
            }
        }
        this._accordionLabel.text = `${arrow} 3P Models (${summary})`;
        this._accordionLabel.style_class = 'yb-accordion-label' + toneCls;
    }

    update(p, enabled, now, clock) {
        const show = enabled && !p.missing;
        this.box.visible = show;
        if (!show) return;

        this._title.text = p.title;
        const age = now - p.reportedAt;
        this._age.text = age < MIN ? 'just now' : duration(age) + ' ago';

        const primary = p.windows.filter(w => w.group !== '3p');
        const extra = p.windows.filter(w => w.group === '3p');

        const ps = this._syncRows(this._primaryBox, primary, this._primaryRows, this._primarySig);
        this._primaryRows = ps.rows;
        this._primarySig = ps.sig;
        primary.forEach((w, i) => this._primaryRows[i].update(w, now, clock, false));

        // Alert banner for worst window across the provider
        const alert = alertFor(worst(p), now, clock);
        if (alert) {
            this._alert.style_class = alert.tone === 'blocked' ? 'yb-alert-blocked' : 'yb-alert-warn';
            this._alertText.text = alert.text;
            this._alert.visible = true;
        } else {
            this._alert.visible = false;
        }

        // Collapsible 3P section
        this._lastExtra = extra;
        this._accordionWrap.visible = extra.length > 0;
        if (extra.length > 0) {
            const es = this._syncRows(this._accordionBox, extra, this._extraRows, this._extraSig);
            this._extraRows = es.rows;
            this._extraSig = es.sig;
            extra.forEach((w, i) => this._extraRows[i].update(w, now, clock, true));
            this._accordionBox.visible = this._expanded3p;
            this._updateAccordionLabel();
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
                cr.setSourceRGBA(0x34 / 255, 0xd3 / 255, 0x99 / 255, 1);
            else
                cr.setSourceRGBA(0x4b / 255, 0x55 / 255, 0x63 / 255, 1);
            cr.fill();

            const kr = r - 2;
            const kx = active ? w - r : r;
            cr.arc(kx, r, kr, 0, 2 * Math.PI);
            cr.setSourceRGBA(1, 1, 1, 0.98);
            cr.fill();
        }
        cr.$dispose();
    });
    return area;
}

const PREF_ITEMS = [
    {id: 'claude', label: 'Claude'},
    {id: 'codex', label: 'Codex'},
    {id: 'antigravity', label: 'AGY'},
];

// Top bar pill: "<logo> ◎ 59%" per enabled provider, tinted amber/coral on warning/blocked.
class PanelChip {
    constructor(parent, iconPath) {
        this.box = new St.BoxLayout({style_class: 'yb-pill', y_align: Clutter.ActorAlign.CENTER});
        this._pair = {outer: null, inner: null};
        const logo = new St.Icon({
            gicon: Gio.icon_new_for_string(iconPath),
            style_class: 'yb-chip-logo',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._rings = usageRings(() => this._pair);
        this._pct = new St.Label({style_class: 'yb-chip-pct', y_align: Clutter.ActorAlign.CENTER});
        for (const a of [logo, this._rings, this._pct]) this.box.add_child(a);
        parent.add_child(this.box);
    }

    update(p, enabled) {
        const show = enabled && !p.missing;
        this.box.visible = show;
        if (!show) return;
        const w = worst(p);
        this._pair = ringPair(p);
        const tone = w?.tone ?? 'normal';
        this.box.style_class = tone === 'warning' ? 'yb-pill yb-pill-warn'
            : tone === 'blocked' ? 'yb-pill yb-pill-blocked' : 'yb-pill';
        this._pct.text = !w ? '—' : tone === 'blocked' ? 'full' : Math.round(w.used) + '%';
        this._pct.style_class = 'yb-chip-pct yb-' + (w ? tone : 'dim');
        this._rings.queue_repaint();
    }
}

const Indicator = GObject.registerClass(
class Indicator extends PanelMenu.Button {
    _init(extPath) {
        super._init(0.5, 'yotsuburn');
        this._extPath = extPath;
        const logo = id => GLib.build_filenamev([extPath, 'icons', id + '-symbolic.svg']);

        // Top bar
        this._panel = new St.BoxLayout({style_class: 'yb-panel', y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this._panel);
        this._chips = {
            claude: new PanelChip(this._panel, logo('claude')),
            codex: new PanelChip(this._panel, logo('codex')),
            antigravity: new PanelChip(this._panel, logo('antigravity')),
        };
        this._empty = new St.Label({text: 'yotsuburn —', style_class: 'yb-empty', y_align: Clutter.ActorAlign.CENTER});
        this._panel.add_child(this._empty);

        // Popup menu container
        this._tooltip = new BarTooltip();
        const rootItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'yb-menu-item',
        });
        const root = vbox('yb-menu-root');
        rootItem.add_child(root);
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

        // Inline collapsible preferences drawer (matches README showcase)
        this._prefsBox = vbox('yb-prefs-box');
        this._prefsBox.visible = false;
        const prefsHead = new St.BoxLayout({style_class: 'yb-prefs-head', x_expand: true});
        const prefsTitle = new St.Label({
            text: 'Agents',
            style_class: 'yb-prefs-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const displayPrefsPath = PREFS_PATH.startsWith(HOME)
            ? '~' + PREFS_PATH.slice(HOME.length) : PREFS_PATH;
        const prefsPath = new St.Label({
            text: displayPrefsPath,
            style_class: 'yb-prefs-path',
            y_align: Clutter.ActorAlign.CENTER,
        });
        prefsHead.add_child(prefsTitle);
        prefsHead.add_child(prefsPath);
        this._prefsBox.add_child(prefsHead);

        const prefsRow = new St.BoxLayout({style_class: 'yb-prefs-row', x_expand: true});
        this._prefState = {claude: true, codex: true, antigravity: true};
        this._prefSwitches = {};
        for (const item of PREF_ITEMS) {
            const btn = new St.Button({
                style_class: 'yb-pref-chip',
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
                can_focus: true,
            });
            const inner = new St.BoxLayout({style_class: 'yb-pref-chip-inner', x_expand: true});
            const ic = new St.Icon({
                gicon: Gio.icon_new_for_string(logo(item.id)),
                style_class: 'yb-pref-icon yb-icon-' + item.id,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const lbl = new St.Label({
                text: item.label,
                style_class: 'yb-pref-label',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const sw = pillSwitch(() => this._prefState[item.id]);
            for (const c of [ic, lbl, sw]) inner.add_child(c);
            btn.set_child(inner);
            btn.connect('clicked', () => {
                const next = {...this._prefState, [item.id]: !this._prefState[item.id]};
                this._prefState = next;
                try {
                    savePrefs({providers: next});
                } catch (e) {
                    logError(e, 'yotsuburn: save prefs');
                }
                this._refresh();
            });
            this._prefSwitches[item.id] = sw;
            prefsRow.add_child(btn);
        }
        this._prefsBox.add_child(prefsRow);
        root.add_child(this._prefsBox);

        // Provider cards
        this._cardsWrap = vbox('yb-cards');
        root.add_child(this._cardsWrap);
        this._cards = {
            claude: new ProviderCard(this._cardsWrap, 'claude', logo('claude'), this._tooltip),
            codex: new ProviderCard(this._cardsWrap, 'codex', logo('codex'), this._tooltip),
            antigravity: new ProviderCard(this._cardsWrap, 'antigravity', logo('antigravity'), this._tooltip),
        };

        // Idle / unconfigured hint footer
        this._idleLabel = new St.Label({style_class: 'yb-idle', visible: false});
        this._idleLabel.clutter_text.line_wrap = true;
        root.add_child(this._idleLabel);

        // Sources & watchers
        this._codex = new CodexSource();
        this._settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._claudeFile = Gio.File.new_for_path(CLAUDE_CACHE);
        this._agyFile = Gio.File.new_for_path(AGY_CACHE);
        this._monitors = [];

        for (const file of [this._claudeFile, this._agyFile]) {
            const monitor = file.monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitors.push({monitor, id: monitor.connect('changed', () => this._refresh())});
        }

        try {
            GLib.mkdir_with_parents(PREFS_DIR, 0o755);
            const prefsMonitor = Gio.File.new_for_path(PREFS_DIR)
                .monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
            this._monitors.push({
                monitor: prefsMonitor,
                id: prefsMonitor.connect('changed', () => this._refresh()),
            });
        } catch (e) {
            logError(e, 'yotsuburn: monitor prefs directory');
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

        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 20, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this._refresh();
    }

    _refresh(force = false) {
        if (force) this._codex.clearCache();
        const now = Math.floor(Date.now() / 1000);
        const clock = this._settings.get_string('clock-format') === '12h';
        const prefs = loadPrefs(this._extPath);
        const en = prefs.providers;
        this._prefState = {...en};
        for (const id of ['claude', 'codex', 'antigravity'])
            this._prefSwitches[id]?.queue_repaint();

        const loaders = {
            claude: () => loadClaude(this._claudeFile, now),
            codex: () => this._codex.load(now),
            antigravity: () => loadAgy(this._agyFile, now),
        };

        const active = [];
        for (const id of ['claude', 'codex', 'antigravity']) {
            if (!en[id]) {
                this._cards[id].update(null, false, now, clock);
                this._chips[id].update(null, false);
                continue;
            }
            const p = loaders[id]();
            active.push(p);
            this._cards[id].update(p, true, now, clock);
            this._chips[id].update(p, true);
        }

        const anyVisible = active.some(p => !p.missing);
        this._empty.visible = !anyVisible;
        this._empty.text = active.length === 0 ? 'yotsuburn' : 'yotsuburn —';

        if (active.length === 0) {
            this._idleLabel.text = 'No coding agents enabled · click ⚙ to select providers.';
            this._idleLabel.visible = true;
        } else {
            const idle = active.filter(p => p.missing);
            this._idleLabel.text = idle.map(p => p.title.split(' · ')[0] + ': ' +
                (p.error ?? 'no report yet') + ' — ' + p.hint).join('\n');
            this._idleLabel.visible = idle.length > 0;
        }

        this.accessible_name = active.filter(p => !p.missing).map(p => p.title + ': ' +
            p.windows.map(w => w.tag + ' ' + (w.state === 'known' ? Math.round(w.used) + '% used' : 'unknown')).join(', '))
            .join('. ') || 'yotsuburn';
    }

    destroy() {
        if (this._timer) GLib.source_remove(this._timer);
        this._timer = 0;
        for (const {monitor, id} of this._monitors ?? []) {
            monitor.disconnect(id);
            monitor.cancel();
        }
        this._monitors = [];
        this._tooltip?.destroy();
        this._tooltip = null;
        super.destroy();
    }
});

export default class YotsuburnExtension extends Extension {
    enable() {
        this._indicator = new Indicator(this.path);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
