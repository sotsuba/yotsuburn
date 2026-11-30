import GLib from 'gi://GLib';

export const MIN = 60;
export const HOUR = 3600;
export const DAY = 86400;
export const OVER_PACE = 10;    // percentage points ahead of time elapsed before warning
export const MIN_ELAPSED = 0.1; // ignore pace in the first 10% of a window

export const TONE_RGB = {
    normal: [0x34, 0xd3, 0x99],  // #34d399 emerald
    warning: [0xf5, 0x9e, 0x0b], // #f59e0b amber
    blocked: [0xe8, 0x6b, 0x55], // #e86b55 coral
};

export function duration(seconds) {
    if (seconds < MIN) return '<1m';
    const minutes = Math.round(seconds / MIN);
    const hours = Math.floor(minutes / 60);
    if (hours >= 24) {
        const h = hours % 24;
        return Math.floor(hours / 24) + 'd' + (h ? ' ' + h + 'h' : '');
    }
    if (!hours) return minutes + 'm';
    return hours + 'h' + (minutes % 60 ? ' ' + minutes % 60 + 'm' : '');
}

export function formatClock(ts, now, clock12h) {
    const at = GLib.DateTime.new_from_unix_local(ts);
    if (!at) return '';
    const time = at.format(clock12h ? '%l:%M%P' : '%H:%M').trim();
    return ts - now < DAY - HOUR ? time : at.format('%a ') + time;
}

export function resetText(ts, now, clock12h) {
    if (!ts) return '—';
    const label = formatClock(ts, now, clock12h);
    if (!label) return '—';
    return ts - now < DAY - HOUR ? '↻ ' + label : label;
}

export function spanTag(seconds) {
    if (seconds === 5 * HOUR) return '5h window';
    if (seconds === 7 * DAY) return '7d window';
    const unit = seconds % DAY === 0 ? seconds / DAY + 'd' : Math.round(seconds / HOUR) + 'h';
    return unit + ' window';
}

export function parseIsoUnix(iso) {
    if (typeof iso !== 'string' || !iso) return null;
    try {
        return GLib.DateTime.new_from_iso8601(iso, null)?.to_unix() ?? null;
    } catch {
        return null;
    }
}

export function analyse(
    {key, tag, order = 0, group = 'primary', span, used = null, amount = null, reset = null},
    now,
    reportedAt
) {
    const w = {
        key, tag, order, group, span,
        state: 'missing', tone: 'normal',
        reset: null, timeFrac: null, ahead: null, capAt: null, earlyBy: null,
    };
    if (Number.isFinite(reset) && reset > 0) w.reset = Math.floor(reset);
    if (w.reset !== null && w.reset <= now) return {...w, state: 'elapsed'};

    if (span && w.reset !== null)
        w.timeFrac = Math.max(0, Math.min(1, (now - (w.reset - span)) / span));

    if (!Number.isFinite(used)) {
        if (Number.isFinite(amount)) return {...w, state: 'amount', amount};
        return w;
    }

    w.state = 'known';
    w.used = Math.max(0, Math.min(100, used));
    if (w.used >= 100) return {...w, tone: 'blocked'};

    if (w.timeFrac !== null && w.timeFrac >= MIN_ELAPSED) {
        w.ahead = w.used - w.timeFrac * 100;
        if (w.ahead > OVER_PACE) {
            w.tone = 'warning';
            // Project from the observation, not from now: idle time is not evidence of slower use.
            const elapsedAtReport = reportedAt - (w.reset - span);
            if (elapsedAtReport > 0 && w.used > 0) {
                const capAt = reportedAt + elapsedAtReport * (100 - w.used) / w.used;
                if (capAt < w.reset) {
                    w.capAt = Math.floor(capAt);
                    w.earlyBy = w.reset - w.capAt;
                }
            }
        }
    }
    return w;
}

// The window that decides whether you can keep working: blocked > over pace > most used.
export function worst(p) {
    const known = p.windows.filter(w => w.state === 'known');
    if (!known.length) return null;
    const rank = {blocked: 2, warning: 1, normal: 0};
    return known.reduce((a, b) => rank[b.tone] > rank[a.tone] ||
        (rank[b.tone] === rank[a.tone] && b.used > a.used) ? b : a);
}

// Weekly-ish windows go outside, short windows inside; per side, the tightest one.
export function ringPair(p) {
    const tight = ws => ws.length ? worst({windows: ws}) ?? ws[0] : null;
    return {
        outer: tight(p.windows.filter(w => w.span >= DAY)),
        inner: tight(p.windows.filter(w => w.span && w.span < DAY)),
    };
}

export function alertFor(w, now, clock12h) {
    if (!w) return null;
    if (w.tone === 'blocked') {
        const suffix = w.reset ? ' · back in ' + duration(w.reset - now) : '';
        return {tone: 'blocked', text: 'Limit reached' + suffix};
    }
    if (w.tone === 'warning') {
        const plus = '+' + Math.round(w.ahead) + '%';
        if (w.capAt && w.earlyBy) {
            const at = formatClock(w.capAt, now, clock12h);
            return {
                tone: 'warning',
                text: `Empty by ${at} (${duration(w.earlyBy)} early · ${plus})`,
            };
        }
        return {tone: 'warning', text: `Over pace ${plus}`};
    }
    return null;
}

export function tooltipFor(w, now) {
    if (!w) return '';
    if (w.state === 'elapsed') return 'Reset passed · refreshes on next report';
    if (w.state === 'amount') return `${w.amount} left in window`;
    if (w.state !== 'known') return 'No quota data yet';

    const used = Math.round(w.used);
    if (w.tone === 'blocked') {
        return 'Limit reached' + (w.reset ? ' · back in ' + duration(w.reset - now) : '');
    }
    if (w.timeFrac === null) return `${used}% used`;

    const elapsed = Math.round(w.timeFrac * 100);
    if (w.tone === 'warning')
        return `Burning +${Math.round(w.ahead)}% faster than elapsed time (${used}% / ${elapsed}%)`;

    const buffer = elapsed - used;
    if (buffer >= 25) return `Well under pace · ${used}% used / ${elapsed}% elapsed`;
    if (buffer > 0) return `On pace · ${buffer}% buffer remaining`;
    return `On pace · ${used}% used / ${elapsed}% elapsed`;
}
