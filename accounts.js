import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.File.prototype, 'load_contents_async');

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const RATE_LIMIT_BACKOFF_SECONDS = 300;
const DEFAULT_DIR = '.claude';

const HOME = GLib.get_home_dir();
const LABELS_FILE = GLib.build_filenamev([GLib.get_user_config_dir(), 'claude-usage', 'labels.json']);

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
 * Each is {dir, label, email, credentials}. labels.json maps a dir name to a label, or to null to hide it.
 */
export async function discoverAccounts() {
    const labels = await readJsonOrNull(LABELS_FILE) ?? {};
    const names = configDirNames().filter(name => labels[name] !== null);
    const accounts = await Promise.all(names.map(async name => {
        const dir = GLib.build_filenamev([HOME, name]);
        // The default config dir keeps its state in ~/.claude.json, others inside the dir
        const statePath = GLib.build_filenamev([name === DEFAULT_DIR ? HOME : dir, '.claude.json']);
        const credentials = GLib.build_filenamev([dir, '.credentials.json']);
        const email = (await readJsonOrNull(statePath))?.oauthAccount?.emailAddress ?? null;
        const hasLogin = Boolean((await readJsonOrNull(credentials))?.claudeAiOauth?.accessToken);
        if (!email && !hasLogin) return null;
        const fallback = name === DEFAULT_DIR ? 'default' : name.slice(DEFAULT_DIR.length + 1);
        return {dir: name, label: labels[name] ?? fallback, email, credentials, hasLogin};
    }));
    return accounts.filter(Boolean);
}

async function readToken(account) {
    const oauth = (await readJson(account.credentials))?.claudeAiOauth;
    if (!oauth?.accessToken) throw new Error('Not logged in — run /login in Claude Code');
    if (oauth.expiresAt && oauth.expiresAt < Date.now())
        throw new Error('Login token expired — open Claude Code on this account to refresh it');
    return oauth.accessToken;
}

export async function fetchUsage(session, account) {
    const token = await readToken(account);
    const msg = Soup.Message.new('GET', USAGE_URL);
    msg.request_headers.append('Authorization', `Bearer ${token}`);
    msg.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
    msg.request_headers.append('Accept', 'application/json');
    const bytes = await session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);
    // get_status() maps to the Soup.Status enum and throws for codes it lacks (e.g. 429)
    const status = msg.status_code;
    if (status === 401) throw new Error('Unauthorized — open Claude Code on this account to refresh login');
    if (status === 429) {
        const retryAfter = parseInt(msg.response_headers.get_one('Retry-After') ?? '', 10);
        const waitSeconds = retryAfter > 0 ? retryAfter : RATE_LIMIT_BACKOFF_SECONDS;
        throw new RateLimitError(Date.now() + waitSeconds * 1000);
    }
    if (status !== 200) throw new Error(`HTTP ${status}`);
    return JSON.parse(new TextDecoder().decode(bytes.get_data()));
}
