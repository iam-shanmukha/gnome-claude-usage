// Menu rows for the token totals of this laptop's sessions.
import St from 'gi://St';
import GObject from 'gi://GObject';

import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {BUCKET} from './tokens.js';
import {PRICES_AS_OF} from './pricing.js';

const {IN, OUT, CW, CR, COST, N, UNPRICED} = BUCKET;

export function formatTokens(n) {
    if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
    return String(n);
}

export function formatCost(usd) {
    if (usd >= 1000) return `$${Math.round(usd).toLocaleString()}`;
    return `$${usd.toFixed(usd >= 100 ? 0 : 2)}`;
}

const totalTokens = b => b[IN] + b[OUT] + b[CW] + b[CR];
// "≈" because models without an API price (other providers) add tokens but no cost
const costText = b => (b[N] === b[UNPRICED] ? 'no API price' : `≈ ${formatCost(b[COST])}${b[UNPRICED] ? '+' : ''}`);

/** A two-line row: title and totals, then the token kinds. */
const TokenRow = GObject.registerClass(
class TokenRow extends PopupMenu.PopupBaseMenuItem {
    _init(title, bucket) {
        super._init({reactive: false, can_focus: false});
        const box = new St.BoxLayout({vertical: true, style_class: 'claude-usage-row', x_expand: true});
        const head = new St.BoxLayout({x_expand: true});
        head.add_child(new St.Label({text: title, style_class: 'claude-usage-title', x_expand: true}));
        head.add_child(new St.Label({text: `${formatTokens(totalTokens(bucket))} · ${costText(bucket)}`,
            style_class: 'claude-usage-title'}));
        box.add_child(head);
        box.add_child(new St.Label({style_class: 'claude-usage-sub',
            text: `in ${formatTokens(bucket[IN])} · out ${formatTokens(bucket[OUT])} · ` +
                `cache write ${formatTokens(bucket[CW])} · read ${formatTokens(bucket[CR])}`}));
        this.add_child(box);
    }
});

function subItem(text) {
    const item = new PopupMenu.PopupMenuItem(text, {reactive: false});
    item.label.add_style_class_name('claude-usage-sub');
    return item;
}

/** Add the token section for one account to `section`. summary: from tokens.summarize, or null while scanning. */
export function addTokenRows(section, summary, error) {
    section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Tokens on this laptop'));
    if (!summary) {
        section.addMenuItem(subItem(error ? `⚠ ${error}` : 'Reading session logs…'));
        return;
    }
    for (const [title, stats] of summary.windows) section.addMenuItem(new TokenRow(title, stats.total));
    const since = summary.firstDay ? ` (since ${summary.firstDay})` : '';
    section.addMenuItem(new TokenRow(`Lifetime${since}`, summary.lifetime.total));
    for (const [family, b] of summary.lifetime.byFamily)
        section.addMenuItem(subItem(`   ${family}: ${formatTokens(totalTokens(b))} · ${costText(b)}`));
    section.addMenuItem(subItem(`≈ = API list price (${PRICES_AS_OF}); your plan is billed separately`));
    if (error) section.addMenuItem(subItem(`⚠ ${error}`));
}
