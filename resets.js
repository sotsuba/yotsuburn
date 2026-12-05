// Which blocked accounts have become usable again. No Shell imports, so gjs can run it.

export const UNKNOWN = Number.MAX_SAFE_INTEGER;

// When an exhausted pool is usable again: the latest reset among its full windows.
// null = nothing is full; UNKNOWN = full, but the reset time is unknown.
export function backAt(windows) {
    const full = windows.filter(w => w.tone === 'blocked');
    return full.length ? Math.max(...full.map(w => w.reset ?? UNKNOWN)) : null;
}

// saved: {key: backAt} for blocked accounts. accounts: every tracked [{key, name, p}].
// Keys absent from accounts (removed or disabled) are dropped silently.
export function checkResets(saved, accounts, now) {
    const blocked = {};
    const back = [];
    for (const {key, name, p} of accounts) {
        const windows = p.missing ? [] : (p.windows ?? []).filter(w => w.group !== '3p');
        const until = backAt(windows);
        const was = saved[key];
        if (until !== null) {
            blocked[key] = until;
        } else if (was !== undefined) {
            // Due by the clock, or a newer report already shows room. An unreadable or
            // partial report proves nothing.
            const usable = windows.length > 0 &&
                windows.every(w => w.state === 'known' || w.state === 'elapsed');
            if (was <= now || usable) back.push(name);
            else blocked[key] = was;
        }
    }
    return {blocked, back};
}
