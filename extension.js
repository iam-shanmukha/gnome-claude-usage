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

import {RateLimitError, discoverAccounts, fetchUsage} from './accounts.js';
import {scanInSubprocess, summarize} from './tokens.js';
import {addTokenRows} from './tokenView.js';

const USAGE_PAGE = 'https://claude.ai/settings/usage';
const REFRESH_SECONDS = 60;
// The long-lived-token probe spends a 1-token message, so it runs at most this often
const PROBE_SECONDS = 300;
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

/** Panel text for one account; the long form is used when it is the only one. */
function panelText(label, data, isOnly) {
    const s = data?.five_hour?.utilization, w = data?.seven_day?.utilization;
    const parts = [['5h', s], ['7d', w]].filter(([, pct]) => typeof pct === 'number');
    if (isOnly) return parts.length ? parts.map(([n, pct]) => `${n} ${Math.round(pct)}%`).join(' · ') : 'Claude';
    return [label, parts.map(([, pct]) => `${Math.round(pct)}%`).join('/')].filter(Boolean).join(' ');
}

const UsageIndicator = GObject.registerClass(
class UsageIndicator extends PanelMenu.Button {
    _init() {
        super._init(0.0, 'Claude Usage');
        this._session = new Soup.Session({timeout: 20});
        // dir name -> {data, updatedAt, error, retryAt}
        this._states = new Map();
        // dir name -> {ledger, error} of the local transcript scan
        this._tokens = new Map();
        this._accounts = [];

        this._panelBox = new St.BoxLayout({style_class: 'claude-usage-panel'});
        this._panelBox.add_child(this._panelLabel('✳ Claude …', 'normal'));
        this.add_child(this._panelBox);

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

    _panelLabel(text, styleSuffix) {
        return new St.Label({text, y_align: Clutter.ActorAlign.CENTER,
            style_class: `claude-usage-label claude-usage-${styleSuffix}`});
    }

    async refresh() {
        if (this._busy) return;
        this._busy = true;
        try {
            const accounts = await discoverAccounts();
            if (!this._session) return; // destroyed meanwhile
            // One account failing must not hide the others
            const states = await Promise.all(accounts.map(a => this._nextState(a, this._states.get(a.dir))));
            if (!this._session) return;
            this._states = new Map(accounts.map((a, i) => [a.dir, states[i]]));
            this._accounts = accounts;
            this._render(accounts);
            this._scanTokens(accounts);
            this._status.label.text = accounts.length
                ? `Checked ${new Date().toLocaleTimeString()}`
                : 'No Claude Code login found (run `claude` and /login)';
        } catch (e) {
            if (!this._session) return;
            this._status.label.text = `Error: ${e.message}`;
            console.warn(`[claude-usage] ${e.message}`);
        } finally {
            this._busy = false;
        }
    }

    /** Update the token ledgers from the transcripts; runs beside the API refresh, never blocks it. */
    async _scanTokens(accounts) {
        if (this._scanning) return;
        this._scanning = true;
        try {
            for (const account of accounts) {
                const prev = this._tokens.get(account.dir);
                let next;
                try {
                    next = {ledger: await scanInSubprocess(account.dir)};
                } catch (e) {
                    if (e.message !== prev?.error) console.warn(`[claude-usage] tokens ${account.label}: ${e.message}`);
                    next = {...prev, error: e.message};
                }
                if (!this._session) return; // destroyed meanwhile
                this._tokens = new Map([...this._tokens, [account.dir, next]]);
            }
            this._render(this._accounts);
        } finally {
            this._scanning = false;
        }
    }

    /** Fetch an account's usage; on failure keep the previous numbers alongside the error. */
    async _nextState(account, prev = {}) {
        if (prev.retryAt && Date.now() < prev.retryAt) return prev;
        if (prev.probe && !prev.error && Date.now() - prev.updatedAt < PROBE_SECONDS * 1000) return prev;
        try {
            const {data, probe} = await fetchUsage(this._session, account);
            return {data, probe, updatedAt: Date.now()};
        } catch (e) {
            // Log once per distinct error rather than every minute
            if (account.hasLogin && e.message !== prev.error) console.warn(`[claude-usage] ${account.label}: ${e.message}`);
            return {...prev, error: e.message, retryAt: e instanceof RateLimitError ? e.retryAt : undefined};
        }
    }

    _render(accounts) {
        this._renderPanel(accounts.filter(a => a.hasLogin));
        this._rowsSection.removeAll();
        for (const account of accounts) this._renderAccount(account);
    }

    _renderPanel(accounts) {
        this._panelBox.destroy_all_children();
        this._panelBox.add_child(this._panelLabel(accounts.length ? '✳' : '✳ Claude ⚠', 'normal'));
        for (const account of accounts) {
            const {data, error} = this._states.get(account.dir);
            const worst = Math.max(data?.five_hour?.utilization ?? 0, data?.seven_day?.utilization ?? 0);
            const text = panelText(account.label, data, accounts.length === 1);
            this._panelBox.add_child(this._panelLabel(
                error ? `${text} ⚠` : text, error ? 'stale' : severity(worst)));
        }
    }

    _renderAccount(account) {
        const {data, updatedAt, error} = this._states.get(account.dir);
        const heading = account.email ? `${account.label} — ${account.email}` : account.label;
        this._rowsSection.addMenuItem(new PopupMenu.PopupSeparatorMenuItem(heading));

        for (const [key, title] of LIMITS) {
            if (typeof data?.[key]?.utilization === 'number')
                this._rowsSection.addMenuItem(new UsageRow(title, data[key].utilization, data[key].resets_at));
        }
        const extra = data?.extra_usage;
        if (extra?.is_enabled && typeof extra.utilization === 'number')
            this._rowsSection.addMenuItem(new UsageRow('Extra usage (monthly)', extra.utilization, null));

        if (error) {
            const asOf = updatedAt ? ` (numbers from ${new Date(updatedAt).toLocaleTimeString()})` : '';
            const item = new PopupMenu.PopupMenuItem(`⚠ ${error}${asOf}`, {reactive: false});
            item.label.add_style_class_name('claude-usage-sub');
            this._rowsSection.addMenuItem(item);
        }
        const tokens = this._tokens.get(account.dir);
        addTokenRows(this._rowsSection, tokens?.ledger ? summarize(tokens.ledger, data) : null, tokens?.error);
    }

    destroy() {
        if (this._timer) GLib.source_remove(this._timer);
        this._timer = null;
        this._session?.abort();
        this._session = null;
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
