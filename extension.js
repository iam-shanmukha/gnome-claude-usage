import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

Gio._promisify(Soup.Session.prototype, 'send_and_read_async');
Gio._promisify(Gio.File.prototype, 'load_contents_async');

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const USAGE_PAGE = 'https://claude.ai/settings/usage';
const CREDENTIALS = GLib.build_filenamev([GLib.get_home_dir(), '.claude', '.credentials.json']);
const REFRESH_SECONDS = 60;
const BAR_WIDTH = 240;

const LIMITS = [
    ['five_hour', 'Session (5h)'],
    ['seven_day', 'Weekly (all models)'],
    ['seven_day_opus', 'Weekly (Opus)'],
    ['seven_day_sonnet', 'Weekly (Sonnet)'],
];

function severity(pct) {
    if (pct >= 90) return 'crit';
    if (pct >= 70) return 'warn';
    return 'normal';
}

function formatReset(iso) {
    if (!iso) return '';
    const ms = new Date(iso).getTime() - Date.now();
    if (ms <= 0) return 'resetting now';
    const mins = Math.floor(ms / 60000);
    const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), m = mins % 60;
    const left = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
    const at = new Date(iso).toLocaleString(undefined,
        {weekday: 'short', hour: '2-digit', minute: '2-digit'});
    return `resets in ${left} (${at})`;
}

const UsageRow = GObject.registerClass(
class UsageRow extends PopupMenu.PopupBaseMenuItem {
    _init(title, pct, resetsAt) {
        super._init({reactive: false, can_focus: false});
        const box = new St.BoxLayout({vertical: true, style_class: 'claude-usage-row', x_expand: true});
        const sev = severity(pct);
        const head = new St.BoxLayout({x_expand: true});
        head.add_child(new St.Label({text: title, style_class: 'claude-usage-title', x_expand: true}));
        head.add_child(new St.Label({text: `${Math.round(pct)}%`, style_class: `claude-usage-title claude-usage-${sev}`}));
        box.add_child(head);

        const track = new St.Widget({style_class: 'claude-usage-track', width: BAR_WIDTH, layout_manager: new Clutter.BinLayout()});
        const fillWidth = Math.max(0, Math.min(1, pct / 100)) * BAR_WIDTH;
        track.add_child(new St.Widget({style_class: `claude-usage-fill claude-usage-fill-${sev}`, width: fillWidth, x_align: Clutter.ActorAlign.START}));
        box.add_child(track);
        box.add_child(new St.Label({text: formatReset(resetsAt), style_class: 'claude-usage-sub'}));
        this.add_child(box);
    }
});

const UsageIndicator = GObject.registerClass(
class UsageIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Claude Usage');
        this._session = new Soup.Session({timeout: 20});
        this._label = new St.Label({text: 'Claude …', y_align: Clutter.ActorAlign.CENTER, style_class: 'claude-usage-label'});
        this.add_child(this._label);

        this._rowsSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._rowsSection);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._status = new PopupMenu.PopupMenuItem('', {reactive: false});
        this.menu.addMenuItem(this._status);

        const refresh = new PopupMenu.PopupMenuItem('⟳  Refresh now');
        refresh.connect('activate', () => this.refresh());
        this.menu.addMenuItem(refresh);
        const open = new PopupMenu.PopupMenuItem('Open claude.ai usage page');
        open.connect('activate', () => Gio.AppInfo.launch_default_for_uri(USAGE_PAGE, null));
        this.menu.addMenuItem(open);

        // Refresh when the menu is opened so details are always current
        this.menu.connect('open-state-changed', (_m, isOpen) => { if (isOpen) this.refresh(); });

        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, REFRESH_SECONDS, () => {
            this.refresh();
            return GLib.SOURCE_CONTINUE;
        });
        this.refresh();
    }

    async _readToken() {
        const [bytes] = await Gio.File.new_for_path(CREDENTIALS).load_contents_async(null);
        const creds = JSON.parse(new TextDecoder().decode(bytes));
        const oauth = creds.claudeAiOauth;
        if (!oauth?.accessToken) throw new Error('No Claude Code login found (run `claude` and /login)');
        if (oauth.expiresAt && oauth.expiresAt < Date.now())
            throw new Error('Login token expired — open Claude Code once to refresh it');
        return oauth.accessToken;
    }

    async _fetchUsage() {
        const token = await this._readToken();
        const msg = Soup.Message.new('GET', USAGE_URL);
        msg.request_headers.append('Authorization', `Bearer ${token}`);
        msg.request_headers.append('anthropic-beta', 'oauth-2025-04-20');
        msg.request_headers.append('Accept', 'application/json');
        const bytes = await this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null);
        const status = msg.get_status();
        if (status === 401) throw new Error('Unauthorized — open Claude Code once to refresh login');
        if (status === 429) throw new Error('Rate limited by API — will retry');
        if (status !== 200) throw new Error(`HTTP ${status}`);
        return JSON.parse(new TextDecoder().decode(bytes.get_data()));
    }

    async refresh() {
        if (this._busy) return;
        this._busy = true;
        try {
            const data = await this._fetchUsage();
            if (!this._label) return; // destroyed meanwhile
            this._render(data);
            this._status.label.text = `Updated ${new Date().toLocaleTimeString()}`;
        } catch (e) {
            if (!this._label) return;
            this._label.text = this._lastText ? `${this._lastText} ⚠` : 'Claude ⚠';
            this._status.label.text = `Error: ${e.message}`;
            console.warn(`[claude-usage] ${e.message}`);
        } finally {
            this._busy = false;
        }
    }

    _render(data) {
        this._rowsSection.removeAll();
        const shown = LIMITS.filter(([key]) => data[key] && typeof data[key].utilization === 'number');
        for (const [key, title] of shown)
            this._rowsSection.addMenuItem(new UsageRow(title, data[key].utilization, data[key].resets_at));

        const extra = data.extra_usage;
        if (extra?.is_enabled && typeof extra.utilization === 'number')
            this._rowsSection.addMenuItem(new UsageRow('Extra usage (monthly)', extra.utilization, null));

        const s = data.five_hour?.utilization, w = data.seven_day?.utilization;
        const parts = [];
        if (typeof s === 'number') parts.push(`5h ${Math.round(s)}%`);
        if (typeof w === 'number') parts.push(`7d ${Math.round(w)}%`);
        this._lastText = parts.length ? `✳ ${parts.join(' · ')}` : '✳ Claude';
        this._label.text = this._lastText;
        const worst = Math.max(s ?? 0, w ?? 0);
        this._label.style_class = `claude-usage-label claude-usage-${severity(worst)}`;
    }

    destroy() {
        if (this._timer) GLib.source_remove(this._timer);
        this._timer = null;
        this._session?.abort();
        this._session = null;
        this._label = null;
        super.destroy();
    }
});

export default class ClaudeUsageExtension extends Extension {
    enable() {
        this._indicator = new UsageIndicator();
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
