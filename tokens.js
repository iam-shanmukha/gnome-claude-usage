// Token use of this laptop's Claude Code sessions, read from the transcripts Claude Code writes to
// <config dir>/projects/**/*.jsonl. Every assistant reply carries a `usage` block.
//
// Claude Code deletes transcripts after 30 days, so the totals are kept in a ledger
// (~/.local/share/claude-usage/<config dir>.json) and each file is read only from where the last
// scan stopped. One reply is often written as several lines, and resumed sessions copy replies
// into a new file, so each reply is counted once by its message id.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {modelFamily, requestCost} from './pricing.js';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'read_async');
Gio._promisify(Gio.File.prototype, 'enumerate_children_async');
Gio._promisify(Gio.File.prototype, 'replace_contents_bytes_async', 'replace_contents_finish');
Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.InputStream.prototype, 'close_async');
Gio._promisify(Gio.Subprocess.prototype, 'wait_check_async');

const LEDGER_VERSION = 1;
const LEDGER_DIR = GLib.build_filenamev([GLib.get_user_data_dir(), 'claude-usage']);
const CHUNK_BYTES = 1 << 20;
const ENUM_BATCH = 100;
const NEWLINE = 0x0a;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Individual replies are kept this long for the 5-hour, today and weekly windows
const EVENT_KEEP_MS = 8 * DAY_MS;
// Copies of a reply only appear in transcripts Claude Code still keeps (30 days)
const SEEN_KEEP_MS = 40 * DAY_MS;

// Token fields of a bucket: [input, output, cacheWrite, cacheRead, costUsd, replies, unpricedReplies]
const IN = 0, OUT = 1, CW = 2, CR = 3, COST = 4, N = 5, UNPRICED = 6;
const emptyBucket = () => [0, 0, 0, 0, 0, 0, 0];

function emptyLedger() {
    return {version: LEDGER_VERSION, files: {}, seen: {}, events: [], days: {}};
}

function ledgerPath(dirName) {
    return GLib.build_filenamev([LEDGER_DIR, `${dirName}.json`]);
}

export async function loadLedger(dirName) {
    try {
        const [bytes] = await Gio.File.new_for_path(ledgerPath(dirName)).load_contents_async(null);
        const ledger = JSON.parse(new TextDecoder().decode(bytes));
        if (ledger?.version === LEDGER_VERSION) return ledger;
        console.warn(`[claude-usage] ignoring ledger ${dirName} with unknown version`);
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            console.warn(`[claude-usage] ledger ${dirName}: ${e.message} — starting a new one`);
    }
    return emptyLedger();
}

async function saveLedger(dirName, ledger) {
    GLib.mkdir_with_parents(LEDGER_DIR, 0o700);
    const bytes = new GLib.Bytes(new TextEncoder().encode(JSON.stringify(ledger)));
    await Gio.File.new_for_path(ledgerPath(dirName)).replace_contents_bytes_async(
        bytes, null, false, Gio.FileCreateFlags.PRIVATE, null);
}

/** {path: size} of every transcript under dir, recursively (subagent transcripts sit in subfolders). */
async function listTranscripts(dir, out = {}) {
    let iter;
    try {
        iter = await dir.enumerate_children_async('standard::name,standard::type,standard::size',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, GLib.PRIORITY_DEFAULT_IDLE, null);
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) console.warn(`[claude-usage] ${dir.get_path()}: ${e.message}`);
        return out;
    }
    for (let infos; (infos = await iter.next_files_async(ENUM_BATCH, GLib.PRIORITY_DEFAULT_IDLE, null)).length;) {
        for (const info of infos) {
            const child = dir.get_child(info.get_name());
            if (info.get_file_type() === Gio.FileType.DIRECTORY) await listTranscripts(child, out);
            else if (info.get_name().endsWith('.jsonl')) out[child.get_path()] = info.get_size();
        }
    }
    return out;
}

/** The reply a transcript line records, or null when it is not a counted assistant reply. */
function parseReply(line) {
    if (!line.includes('"usage"')) return null;
    let d;
    try {
        d = JSON.parse(line);
    } catch {
        return null; // a partial or corrupt line; Claude Code itself skips these too
    }
    const m = d?.message, u = m?.usage;
    if (d?.type !== 'assistant' || typeof u !== 'object' || !u || !m.model || m.model === '<synthetic>') return null;
    const ts = Date.parse(d.timestamp);
    const id = m.id ?? d.requestId ?? d.uuid;
    if (!id || !Number.isFinite(ts)) return null;
    const num = v => (Number.isFinite(v) && v > 0 ? v : 0);
    const cacheWrite = num(u.cache_creation_input_tokens);
    const cacheWrite1h = Math.min(cacheWrite, num(u.cache_creation?.ephemeral_1h_input_tokens));
    const t = {input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens),
        cacheWrite5m: cacheWrite - cacheWrite1h, cacheWrite1h, fast: u.speed === 'fast'};
    return {id, ts, model: m.model, t, cost: requestCost(m.model, t)};
}

function localDay(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addTo(bucket, r) {
    const t = r.t;
    bucket[IN] += t.input;
    bucket[OUT] += t.output;
    bucket[CW] += t.cacheWrite5m + t.cacheWrite1h;
    bucket[CR] += t.cacheRead;
    bucket[COST] += r.cost ?? 0;
    bucket[N] += 1;
    if (r.cost === null) bucket[UNPRICED] += 1;
}

/** Count a reply into the ledger unless an earlier line or file already did. */
function record(ledger, r) {
    if (ledger.seen[r.id]) return;
    ledger.seen[r.id] = r.ts;
    const day = (ledger.days[localDay(r.ts)] ??= {});
    addTo(day[r.model] ??= emptyBucket(), r);
    const t = r.t;
    ledger.events.push([r.ts, r.model, t.input, t.output, t.cacheWrite5m + t.cacheWrite1h, t.cacheRead, r.cost]);
}

function concat(a, b) {
    if (!a.length) return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
}

/** Read the complete lines a transcript gained since `offset`; returns the new offset. */
async function readNewLines(path, offset, onLine) {
    const stream = await Gio.File.new_for_path(path).read_async(GLib.PRIORITY_DEFAULT_IDLE, null);
    const decoder = new TextDecoder();
    try {
        if (offset > 0) stream.seek(offset, GLib.SeekType.SET, null);
        let pending = new Uint8Array(0);
        for (;;) {
            const bytes = await stream.read_bytes_async(CHUNK_BYTES, GLib.PRIORITY_DEFAULT_IDLE, null);
            if (bytes.get_size() === 0) break;
            const buf = concat(pending, bytes.toArray());
            const end = buf.lastIndexOf(NEWLINE) + 1;
            // A line still being written stays for the next scan
            pending = buf.subarray(end);
            if (end === 0) continue;
            for (const line of decoder.decode(buf.subarray(0, end)).split('\n')) if (line) onLine(line);
            offset += end;
        }
    } finally {
        await stream.close_async(GLib.PRIORITY_DEFAULT_IDLE, null).catch(() => {});
    }
    return offset;
}

function prune(ledger, now) {
    const seen = Object.fromEntries(Object.entries(ledger.seen).filter(([, ts]) => now - ts < SEEN_KEEP_MS));
    const events = ledger.events.filter(([ts]) => now - ts < EVENT_KEEP_MS);
    return {...ledger, seen, events};
}

const SCANNER = Gio.File.new_for_uri(import.meta.url).get_parent().get_child('scan-cli.js').get_path();

/**
 * Run scanAccount in a separate gjs process and return the saved ledger. Reading hundreds of MB of
 * transcripts creates far more garbage than GNOME Shell's own heap should collect, so the shell
 * itself only ever reads the small ledger file.
 */
export async function scanInSubprocess(dirName) {
    const proc = Gio.Subprocess.new(['gjs', '-m', SCANNER, dirName],
        Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
    try {
        await proc.wait_check_async(null);
    } catch (e) {
        const err = proc.get_stderr_pipe();
        const bytes = err?.read_bytes(4096, null);
        const detail = bytes?.get_size() ? new TextDecoder().decode(bytes.toArray()).trim().split('\n').pop() : e.message;
        throw new Error(`log scan failed: ${detail}`);
    }
    return loadLedger(dirName);
}

/**
 * Bring an account's ledger up to date with its transcripts and save it. Reads only what was
 * appended since the last scan, so after the first one a scan takes a few milliseconds.
 */
export async function scanAccount(dirName) {
    const projects = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_home_dir(), dirName, 'projects']));
    const sizes = await listTranscripts(projects);
    const loaded = await loadLedger(dirName);
    // Work on a copy so a failed scan leaves the saved ledger untouched
    const ledger = {...loaded, seen: {...loaded.seen}, events: [...loaded.events],
        days: JSON.parse(JSON.stringify(loaded.days)), files: {}};
    let changed = Object.keys(loaded.files).some(p => !(p in sizes));
    for (const [path, size] of Object.entries(sizes)) {
        // A file that shrank was rewritten: read it again, duplicates are skipped by id
        const prev = loaded.files[path] ?? 0;
        const start = size < prev ? 0 : prev;
        if (size === start) {
            ledger.files[path] = start;
            continue;
        }
        try {
            ledger.files[path] = await readNewLines(path, start, line => {
                const r = parseReply(line);
                if (r) record(ledger, r);
            });
            changed = true;
        } catch (e) {
            ledger.files[path] = prev;
            console.warn(`[claude-usage] ${path}: ${e.message}`);
        }
    }
    const result = prune(ledger, Date.now());
    if (changed) await saveLedger(dirName, result);
    return result;
}

function sumBuckets(buckets) {
    return buckets.reduce((acc, b) => acc.map((v, i) => v + (b[i] ?? 0)), emptyBucket());
}

/** {total, byFamily: [[family, bucket], ...]} of the replies since `since` (ms). */
function windowStats(ledger, since) {
    const byModel = {};
    for (const [ts, model, i, o, cw, cr, cost] of ledger.events) {
        if (ts < since) continue;
        const b = (byModel[model] ??= emptyBucket());
        b[IN] += i; b[OUT] += o; b[CW] += cw; b[CR] += cr; b[COST] += cost ?? 0; b[N] += 1;
        if (cost === null) b[UNPRICED] += 1;
    }
    return group(byModel);
}

function group(byModel) {
    const families = {};
    for (const [model, b] of Object.entries(byModel)) (families[modelFamily(model)] ??= []).push(b);
    const byFamily = Object.entries(families).map(([f, bs]) => [f, sumBuckets(bs)])
        .sort((a, b) => b[1][COST] - a[1][COST] || b[1][OUT] - a[1][OUT]);
    return {total: sumBuckets(byFamily.map(([, b]) => b)), byFamily};
}

function lifetimeStats(ledger) {
    const byModel = {};
    for (const models of Object.values(ledger.days))
        for (const [model, b] of Object.entries(models)) byModel[model] = sumBuckets([byModel[model] ?? emptyBucket(), b]);
    return group(byModel);
}

/**
 * Totals for the menu. `limits` is the usage endpoint's data, whose reset times give the start
 * of the current 5-hour and weekly windows; without them the windows are the last 5 hours / 7 days.
 */
export function summarize(ledger, limits, now = Date.now()) {
    const windowStart = (key, length) => {
        const reset = Date.parse(limits?.[key]?.resets_at ?? '');
        return Number.isFinite(reset) && reset > now ? reset - length : now - length;
    };
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const firstDay = Object.keys(ledger.days).sort()[0] ?? null;
    return {
        windows: [
            ['Session (5h)', windowStats(ledger, windowStart('five_hour', 5 * HOUR_MS))],
            ['Today', windowStats(ledger, midnight.getTime())],
            ['Week', windowStats(ledger, windowStart('seven_day', 7 * DAY_MS))],
        ],
        lifetime: lifetimeStats(ledger),
        firstDay,
    };
}

export const BUCKET = {IN, OUT, CW, CR, COST, N, UNPRICED};
