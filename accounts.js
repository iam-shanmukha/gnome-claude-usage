import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.File.prototype, 'load_contents_async');

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
// Long-lived tokens from `claude setup-token` only have the user:inference scope, which the usage
// endpoint rejects. For those we send a 1-token message and read the rate-limit response headers.
const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
const PROBE_MODEL = 'claude-haiku-5-5';
const PROBE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.";
const PROBE_WINDOWS = [['five_hour', '5h'], ['seven_day', '7d']];
const RATE_LIMIT_BACKOFF_SECONDS = 300;
const DEFAULT_DIR = '.claude';

const HOME = GLib.get_home_dir();
const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'claude-usage']);
const LABELS_FILE = GLib.build_filenamev([CONFIG_DIR, 'labels.json']);
// Maps a config dir name to a file holding a long-lived token, e.g. {".claude-jay": "~/.config/claude-accounts/jay.token"}
const TOKENS_FILE = GLib.build_filenamev([CONFIG_DIR, 'tokens.json']);

export class RateLimitError extends Error {
    constructor(retryAt) {
        super(`Rate limited by API — retrying at ${new Date(retryAt).toLocaleTimeString()}`);
        this.retryAt = retryAt;
    }
}

/** Parse a JSON file; null if it does not exist, throws if it cannot be read or parsed. */
async function readJson(path) {
    let bytes;
    try {
        [bytes] = await Gio.File.new_for_path(path).load_contents_async(null);
    } catch (e) {
        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) return null;
        throw e;
    }
    return JSON.parse(new TextDecoder().decode(bytes));
}

/** Trimmed contents of a text file; null if missing or empty, other read errors are logged. */
async function readText(path) {
    try {
        const [bytes] = await Gio.File.new_for_path(path).load_contents_async(null);
        return new TextDecoder().decode(bytes).trim() || null;
    } catch (e) {
        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) console.warn(`[claude-usage] ${path}: ${e.message}`);
        return null;
    }
}

function expandHome(path) {
    return path.startsWith('~/') ? GLib.build_filenamev([HOME, path.slice(2)]) : path;
}

/** Like readJson, but an unreadable file is logged and treated as missing. */
async function readJsonOrNull(path) {
    try {
        return await readJson(path);
    } catch (e) {
        console.warn(`[claude-usage] ${path}: ${e.message}`);
        return null;
    }
}

/** Names of the Claude Code config dirs in $HOME, default one first. */
function configDirNames() {
    const names = [];
    const iter = Gio.File.new_for_path(HOME).enumerate_children(
        'standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
    for (let info = iter.next_file(null); info; info = iter.next_file(null)) {
        const name = info.get_name();
        const isDir = info.get_file_type() === Gio.FileType.DIRECTORY;
        if (isDir && (name === DEFAULT_DIR || name.startsWith(`${DEFAULT_DIR}-`))) names.push(name);
    }
    iter.close(null);
    return names.sort();
}

/**
 * Accounts with a claude.ai identity, i.e. skipping dirs that only point at another API.
 * Each is {dir, label, email, credentials, tokenFile, hasLogin}. labels.json maps a dir name to a label, or to null to hide it.
 */
export async function discoverAccounts() {
    const labels = await readJsonOrNull(LABELS_FILE) ?? {};
    const tokenFiles = await readJsonOrNull(TOKENS_FILE) ?? {};
    const names = configDirNames().filter(name => labels[name] !== null);
    const accounts = await Promise.all(names.map(async name => {
        const dir = GLib.build_filenamev([HOME, name]);
        // The default config dir keeps its state in ~/.claude.json, others inside the dir
        const statePath = GLib.build_filenamev([name === DEFAULT_DIR ? HOME : dir, '.claude.json']);
        const credentials = GLib.build_filenamev([dir, '.credentials.json']);
        const email = (await readJsonOrNull(statePath))?.oauthAccount?.emailAddress ?? null;
        const tokenFile = typeof tokenFiles[name] === 'string' ? expandHome(tokenFiles[name]) : null;
        const hasLogin = Boolean((await readJsonOrNull(credentials))?.claudeAiOauth?.accessToken) ||
            Boolean(tokenFile && await readText(tokenFile));
        if (!email && !hasLogin) return null;
        const fallback = name === DEFAULT_DIR ? 'default' : name.slice(DEFAULT_DIR.length + 1);
        return {dir: name, label: labels[name] ?? fallback, email, credentials, tokenFile, hasLogin};
    }));
    return accounts.filter(Boolean);
}

/**
 * The token to use: Claude Code's own login if it is still valid (full usage details), otherwise the
 * long-lived token from tokens.json (headers probe). {token, probe}
 */
async function readAuth(account) {
    const oauth = (await readJson(account.credentials))?.claudeAiOauth;
    const expired = Boolean(oauth?.expiresAt && oauth.expiresAt < Date.now());
    if (oauth?.accessToken && !expired) return {token: oauth.accessToken, probe: false};
    const longLived = account.tokenFile ? await readText(account.tokenFile) : null;
    if (longLived) return {token: longLived, probe: true};
    if (account.tokenFile) throw new Error(`Token file ${account.tokenFile} is missing or empty`);
    if (expired) throw new Error('Login token expired — open Claude Code on this account to refresh it');
    throw new Error('Not logged in — run /login in Claude Code');
}

function rateLimitError(msg) {
    const retryAfter = parseInt(msg.response_headers.get_one('Retry-After') ?? '', 10);
    const waitSeconds = retryAfter > 0 ? retryAfter : RATE_LIMIT_BACKOFF_SECONDS;
    return new RateLimitError(Date.now() + waitSeconds * 1000);
}

async function send(session, msg, token, body = null) {
    msg.request_headers.append('Authorization', `Bearer ${token}`);
    msg.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
    msg.request_headers.append('Accept', 'application/json');
    if (body) msg.set_request_body_from_bytes('application/json', new GLib.Bytes(new TextEncoder().encode(JSON.stringify(body))));
    const bytes = await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);
    // get_status() maps to the Soup.Status enum and throws for codes it lacks (e.g. 429)
    return {status: msg.status_code, bytes};
}

/** Usage in the same shape as the usage endpoint, built from anthropic-ratelimit-unified-* headers. */
function usageFromHeaders(headers) {
    const data = {};
    for (const [key, name] of PROBE_WINDOWS) {
        const util = parseFloat(headers.get_one(`anthropic-ratelimit-unified-${name}-utilization`) ?? '');
        const reset = parseInt(headers.get_one(`anthropic-ratelimit-unified-${name}-reset`) ?? '', 10);
        if (Number.isFinite(util))
            data[key] = {utilization: util * 100, resets_at: reset > 0 ? new Date(reset * 1000).toISOString() : null};
    }
    return Object.keys(data).length ? data : null;
}

async function probeUsage(session, token) {
    const msg = Soup.Message.new('POST', MESSAGES_URL);
    msg.request_headers.append('anthropic-version', '2023-06-01');
    const {status} = await send(session, msg, token, {
        model: PROBE_MODEL, max_tokens: 1, system: PROBE_SYSTEM,
        messages: [{role: 'user', content: 'hi'}],
    });
    if (status === 401) throw new Error('Long-lived token rejected — run claude setup-token again');
    // A 429 at the limit still carries the utilization headers
    const data = usageFromHeaders(msg.response_headers);
    if (data) return data;
    if (status === 429) throw rateLimitError(msg);
    throw new Error(status === 200 ? 'No rate-limit headers in response' : `HTTP ${status}`);
}

/** {data, probe}: probe is true when the numbers came from the long-lived token's message probe. */
export async function fetchUsage(session, account) {
    const {token, probe} = await readAuth(account);
    if (probe) return {data: await probeUsage(session, token), probe};
    const msg = Soup.Message.new('GET', USAGE_URL);
    const {status, bytes} = await send(session, msg, token);
    if (status === 401) throw new Error('Unauthorized — open Claude Code on this account to refresh login');
    if (status === 429) throw rateLimitError(msg);
    if (status !== 200) throw new Error(`HTTP ${status}`);
    return {data: JSON.parse(new TextDecoder().decode(bytes.get_data())), probe};
}
