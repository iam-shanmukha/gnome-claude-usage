// What a request would cost on the Claude API at list prices, to compare against the plan.
// USD per million tokens. Cache writes are 1.25x input (5-minute TTL) and 2x input (1-hour TTL).
// Source: Anthropic API price list as of 2026-11. Update here when prices change; costs are
// computed when a request is first counted, so older totals keep the prices of their time.
export const PRICES_AS_OF = '2026-11';

const CACHE_WRITE_5M = 1.25;
const CACHE_WRITE_1H = 2;
// Claude Haiku 5.5 charges more once a prompt is over this many tokens
const HAIKU_55_TIER_TOKENS = 100_000;

// First matching prefix wins, so list longer ids first.
const PRICES = [
    ['claude-fable-5-2', {input: 8, output: 40, cacheRead: 0.20}],
    ['claude-mythos-5-2', {input: 8, output: 40, cacheRead: 0.20}],
    ['claude-fable-5-1', {input: 10, output: 50, cacheRead: 0.25}],
    ['claude-mythos-5-1', {input: 10, output: 50, cacheRead: 0.25}],
    ['claude-fable-5', {input: 10, output: 50, cacheRead: 1}],
    ['claude-mythos-5', {input: 10, output: 50, cacheRead: 1}],
    ['claude-opus-5-5', {input: 4, output: 20, cacheRead: 0.20}],
    ['claude-opus-5', {input: 5, output: 25, cacheRead: 0.50}],
    ['claude-opus-4-8', {input: 5, output: 25, cacheRead: 0.50}],
    ['claude-opus-4-7', {input: 5, output: 25, cacheRead: 0.50}],
    ['claude-opus-4-6', {input: 5, output: 25, cacheRead: 0.50}],
    ['claude-sonnet-5-5', {input: 2, output: 10, cacheRead: 0.10}],
    ['claude-sonnet-5', {input: 2, output: 10, cacheRead: 0.20}],
    ['claude-sonnet-4-6', {input: 3, output: 15, cacheRead: 0.30}],
    ['claude-haiku-5-5', {input: 0.10, output: 0.50, cacheRead: 0.01,
        above: {input: 0.50, output: 2.50, cacheRead: 0.05}}],
    ['claude-haiku-4-5', {input: 1, output: 5, cacheRead: 0.10}],
];

// Fast mode bills at twice the standard rates
const FAST_MULTIPLIER = 2;

/**
 * Cost in USD of one request, or null when the model has no known API price
 * (other providers, local models). t: {input, output, cacheWrite5m, cacheWrite1h, cacheRead, fast}
 */
export function requestCost(model, t) {
    const entry = PRICES.find(([prefix]) => model.startsWith(prefix));
    if (!entry) return null;
    const base = entry[1];
    const prompt = t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead;
    const p = base.above && prompt > HAIKU_55_TIER_TOKENS ? base.above : base;
    const perMillion = t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead +
        (t.cacheWrite5m * CACHE_WRITE_5M + t.cacheWrite1h * CACHE_WRITE_1H) * p.input;
    return perMillion / 1e6 * (t.fast ? FAST_MULTIPLIER : 1);
}

/** "Opus", "Sonnet", ... for Claude models; the raw id for anything else. */
export function modelFamily(model) {
    const m = /^claude-(opus|sonnet|haiku|fable|mythos)/.exec(model);
    return m ? m[1][0].toUpperCase() + m[1].slice(1) : model;
}
