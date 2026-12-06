import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    HOUR, DAY,
    duration, resetText, spanTag, parseIsoUnix,
    analyse, worst, ringPair, tooltipFor,
} from '../pace.js';
import {UNKNOWN, backAt, checkResets} from '../resets.js';
import {normalizePrefs, loadPrefs, savePrefs, loadPrefsAsync, savePrefsAsync} from '../prefs-store.js';

let passed = 0;

function assert(cond, msg) {
    if (!cond) throw new Error('Assertion failed: ' + msg);
}

function assertEqual(actual, expected, msg) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new Error(`${msg}: expected ${e}, got ${a}`);
}

function test(name, fn) {
    fn();
    passed++;
    print(`PASS ${name}`);
}

test('duration and spanTag formatting', () => {
    assertEqual(duration(30), '<1m', 'sub-minute');
    assertEqual(duration(120), '2m', 'minutes');
    assertEqual(duration(3600 + 900), '1h 15m', 'hours and minutes');
    assertEqual(duration(2 * DAY + 3 * HOUR), '2d 3h', 'days and hours');
    assertEqual(spanTag(5 * HOUR), '5h', '5h tag');
    assertEqual(spanTag(7 * DAY), '7d', '7d tag');
});

test('resetText and parseIsoUnix', () => {
    const now = 1_700_000_000;
    assertEqual(resetText(null, now), '—', 'missing reset');
    assertEqual(resetText(now - 5, now), '↻ now', 'past reset');
    assertEqual(resetText(now + 2 * HOUR, now), '↻ in 2h', 'future reset');
    assert(parseIsoUnix('2026-12-06T00:00:00Z') > 0, 'valid iso');
    assertEqual(parseIsoUnix('not-a-date'), null, 'invalid iso');
    assertEqual(parseIsoUnix(''), null, 'empty iso');
});

test('analyse detects normal, over-pace warning, blocked, elapsed, amount, and missing', () => {
    const now = 1_700_000_000;
    const span = 10 * HOUR;
    const reset = now + 5 * HOUR; // 50% elapsed

    const ok = analyse({key: 'w1', tag: '5h', span, used: 45, reset}, now, now);
    assertEqual(ok.state, 'known', 'ok state');
    assertEqual(ok.tone, 'normal', 'ok tone');

    const warn = analyse({key: 'w2', tag: '5h', span, used: 75, reset}, now, now);
    assertEqual(warn.tone, 'warning', 'warning tone');
    assert(warn.capAt !== null && warn.capAt < reset, 'projects capAt before reset');
    assert(tooltipFor(warn, now).includes('Burning +25%'), 'warning tooltip');

    // Early window (<10% elapsed) should not warn.
    const early = analyse({key: 'w3', tag: '5h', span, used: 50, reset: now + 9.5 * HOUR}, now, now);
    assertEqual(early.tone, 'normal', 'ignores pace in first 10%');

    const blocked = analyse({key: 'w4', tag: '5h', span, used: 100, reset}, now, now);
    assertEqual(blocked.tone, 'blocked', 'blocked tone');

    const elapsed = analyse({key: 'w5', tag: '5h', span, used: 90, reset: now - 1}, now, now);
    assertEqual(elapsed.state, 'elapsed', 'elapsed state');

    const amount = analyse({key: 'w6', tag: '5h', span, amount: 12, reset}, now, now);
    assertEqual(amount.state, 'amount', 'amount state');
    assertEqual(amount.amount, 12, 'amount preserved');

    const missing = analyse({key: 'w7', tag: '5h', span}, now, now);
    assertEqual(missing.state, 'missing', 'missing state');
});

test('worst and ringPair prioritize severity and split outer/inner windows', () => {
    const p = {
        windows: [
            {key: '5h', span: 5 * HOUR, state: 'known', tone: 'normal', used: 80},
            {key: '7d', span: 7 * DAY, state: 'known', tone: 'warning', used: 60},
            {key: 'm', span: 5 * HOUR, state: 'missing'},
        ],
    };
    assertEqual(worst(p).key, '7d', 'warning beats higher normal usage');
    const pair = ringPair(p);
    assertEqual(pair.outer.key, '7d', 'outer ring');
    assertEqual(pair.inner.key, '5h', 'inner ring');
});

test('resets: backAt and checkResets lifecycle', () => {
    const now = 1_700_000_000;
    assertEqual(backAt([{tone: 'normal', reset: now + 100}]), null, 'no blocked windows');
    assertEqual(backAt([{tone: 'blocked', reset: null}]), UNKNOWN, 'unknown reset');
    assertEqual(
        backAt([{tone: 'blocked', reset: now + 100}, {tone: 'blocked', reset: now + 500}]),
        now + 500,
        'latest reset wins'
    );

    const acc = (windows, missing = false) => [{key: 'agy|work', name: 'agy · work', p: {missing, windows}}];

    // Becomes blocked
    let res = checkResets({}, acc([
        {group: 'primary', state: 'known', tone: 'blocked', reset: now + 60},
        {group: '3p', state: 'known', tone: 'blocked', reset: now + 9999},
    ]), now);
    assertEqual(res.blocked, {'agy|work': now + 60}, 'ignores 3p when recording blocked');
    assertEqual(res.back, [], 'not back yet');

    // Missing/partial report must not falsely trigger reset notification before due time
    res = checkResets(res.blocked, acc([], true), now + 10);
    assertEqual(res.blocked, {'agy|work': now + 60}, 'keeps blocked when report missing');
    assertEqual(res.back, [], 'no false alert on missing report');

    // Usable report with room notifies immediately
    res = checkResets(res.blocked, acc([
        {group: 'primary', state: 'known', tone: 'normal', reset: now + 1000},
    ]), now + 20);
    assertEqual(res.blocked, {}, 'cleared from blocked');
    assertEqual(res.back, ['agy · work'], 'notifies when usable');

    // Clock passing blocked reset also notifies even if report is missing
    res = checkResets({'agy|work': now + 60}, acc([], true), now + 60);
    assertEqual(res.back, ['agy · work'], 'notifies when clock passes reset');
});

test('prefs-store normalize, save, and load', () => {
    const normalized = normalizePrefs({
        providers: {claude: false, codex: 'invalid'},
        accounts: {
            codex: [
                {name: 'work', path: '~/.codex-work/sessions'},
                {name: 'bad', path: 'relative/path'},
                {name: '', path: '/tmp/empty-name'},
            ],
        },
    });
    assertEqual(normalized.providers, {claude: false, codex: true, antigravity: true}, 'providers normalized');
    assertEqual(normalized.accounts, {codex: [{name: 'work', path: '~/.codex-work/sessions'}]}, 'accounts filtered');
    assertEqual(normalized.panel, {box: 'right', index: 0}, 'panel defaults');

    const customPanel = normalizePrefs({panel: {box: 'center', index: 2}});
    assertEqual(customPanel.panel, {box: 'center', index: 2}, 'valid panel preserved');

    const invalidPanel = normalizePrefs({panel: {box: 'bottom', index: -3}}, {panel: {box: 'left', index: 1}});
    assertEqual(invalidPanel.panel, {box: 'left', index: 1}, 'invalid panel falls back to base');

    const floatPanel = normalizePrefs({panel: {box: 'left', index: 1.5}});
    assertEqual(floatPanel.panel, {box: 'left', index: 0}, 'non-integer index falls back to default');

    const tmpDir = GLib.Dir.make_tmp('yotsuburn-test-XXXXXX');
    try {
        const userPath = GLib.build_filenamev([tmpDir, 'nested', 'prefs.json']);
        const saved = savePrefs({
            providers: {claude: false, codex: true, antigravity: false},
            panel: {box: 'left', index: 3},
        }, userPath);
        assertEqual(saved.providers.antigravity, false, 'saved value');
        assertEqual(saved.panel, {box: 'left', index: 3}, 'saved panel');
        const loaded = loadPrefs(null, userPath);
        assertEqual(loaded.providers, {claude: false, codex: true, antigravity: false}, 'loaded matches saved');
        assertEqual(loaded.panel, {box: 'left', index: 3}, 'loaded panel matches saved');
    } finally {
        const nested = Gio.File.new_for_path(GLib.build_filenamev([tmpDir, 'nested', 'prefs.json']));
        try {
            nested.delete(null);
            Gio.File.new_for_path(GLib.build_filenamev([tmpDir, 'nested'])).delete(null);
            Gio.File.new_for_path(tmpDir).delete(null);
        } catch {
            // best-effort cleanup
        }
    }
});

// The shell uses the async pair; it must agree with the sync one used by prefs.js.
const tmpAsync = GLib.dir_make_tmp('yotsuburn-async-XXXXXX');
const asyncPath = GLib.build_filenamev([tmpAsync, 'nested', 'prefs.json']);
try {
    const saved = await savePrefsAsync({
        providers: {claude: true, codex: false, antigravity: true},
        panel: {box: 'center', index: 1},
    }, asyncPath);
    const loaded = await loadPrefsAsync(null, asyncPath);
    assertEqual(loaded, saved, 'async round-trip');
    assertEqual(loadPrefs(null, asyncPath), saved, 'sync loader reads async save');
    const missing = await loadPrefsAsync(null, GLib.build_filenamev([tmpAsync, 'none.json']));
    assertEqual(missing.providers, {claude: true, codex: true, antigravity: true}, 'missing file -> defaults');
    assertEqual(missing.panel, {box: 'right', index: 0}, 'missing file -> panel defaults');
    passed++;
    print('PASS async prefs round-trip');
} finally {
    GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(tmpAsync)}`);
}

print(`\n${passed} JS test(s) passed.`);
