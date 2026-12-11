// The watchlist and its refresh loop. Herdr's APIs come in through `host`,
// so tests drive it under Node with a fake clock and network.
import {
  ALERT_KINDS, BINANCE_BATCH, MAX_ALERTS, QuoteError, alertTriggered, formatAlert, parseAlert, STARTER_SYMBOLS, binanceKlinesUrl, binanceUrl, decodeBinance, decodeKlines, decodeYahoo,
  isCryptoPair, isOandaSymbol, decodeOanda, normalizeSymbol, oandaUrl, yahooUrl,
} from "./quotes.js";

export const INTERVAL_MS = 60_000;
// Stock requests are spaced at least this far apart.
export const YAHOO_SPACING_MS = 1_000;

export function readPreferences(value) {
  // Nothing saved yet: a starter list, until the first edit saves the person's own.
  if (value === undefined || value === null) return { version: 1, symbols: [...STARTER_SYMBOLS], paused: false, alerts: [] };
  const saved = typeof value === "object" ? value : null;
  const symbols = [];
  if (saved?.version === 1 && Array.isArray(saved.symbols)) {
    for (const raw of saved.symbols) {
      if (typeof raw !== "string") continue;
      try {
        const symbol = normalizeSymbol(raw);
        if (!symbols.includes(symbol)) symbols.push(symbol);
      } catch { /* Skip one bad entry, not the whole list. */ }
    }
  }
  const alerts = [];
  if (saved?.version === 1 && Array.isArray(saved.alerts)) {
    for (const a of saved.alerts) {
      if (!a || typeof a.id !== "string" || !ALERT_KINDS.includes(a.kind) || !(Number(a.value) > 0)) continue;
      try {
        alerts.push({ id: a.id, symbol: normalizeSymbol(a.symbol), kind: a.kind, value: Number(a.value),
          fired: typeof a.fired === "number" ? a.fired : null });
      } catch { /* skip one bad alert */ }
    }
  }
  return { version: 1, symbols, paused: saved?.version === 1 && saved.paused === true, alerts: alerts.slice(0, MAX_ALERTS) };
}

/**
 * host: {
 *   load(): unknown, save(preferences): void          // the saved watchlist
 *   fetch(url): Promise<{ status, ok, text }>          // GET, body read
 *   now(): number, sleep(ms): Promise<void>
 *   changed(): void                                    // redraw, from the loop only
 * }
 */
export class Watchlist {
  constructor(host, intervalMs = INTERVAL_MS) {
    this.host = host;
    this.intervalMs = intervalMs;
    this.preferences = readPreferences(host.load());
    this.quotes = {};
    this.errors = {};
    this.message = "";
    this.loading = false;
    this.retryAt = 0;
    this.rateFailures = 0;
    this.revision = 0;
    this.stopped = false;
    this.manual = false;
    this.dirty = true;
    this.lastYahooAt = -Infinity;
    this.wake = null;
  }

  // Edits are synchronous (the store is Herdr's shared state) and return a short notice.
  edit(change) {
    const preferences = readPreferences(this.host.load());
    const message = change(preferences);
    this.host.save(preferences);
    this.adopt(preferences);
    this.revision++;
    this.dirty = true;
    this.poke();
    return message;
  }

  add(input) {
    const alert = parseAlert(input);
    if (alert) return this.addAlert(alert);
    const symbol = normalizeSymbol(input);
    return this.edit((p) => {
      if (p.symbols.includes(symbol)) return `${symbol} is already on your watchlist.`;
      p.symbols.push(symbol);
      return `Added ${symbol}.`;
    });
  }

  /** Sets (or re-arms) an alert; its ticker joins the watchlist so there is a quote to compare. */
  addAlert({ symbol, kind, value }) {
    return this.edit((p) => {
      const label = `${symbol} ${formatAlert({ kind, value })}`;
      const same = p.alerts.find((a) => a.symbol === symbol && a.kind === kind && a.value === value);
      if (same) { same.fired = null; return `Alert re-armed: ${label}.`; }
      if (p.alerts.length >= MAX_ALERTS) throw new QuoteError(`At most ${MAX_ALERTS} alerts.`);
      if (!p.symbols.includes(symbol)) p.symbols.push(symbol);
      p.alerts.push({ id: `${this.host.now().toString(36)}${(this.alertCount = (this.alertCount ?? 0) + 1).toString(36)}`,
        symbol, kind, value, fired: null });
      return `Alert set: ${label}.`;
    });
  }

  removeAlert(id) {
    return this.edit((p) => {
      p.alerts = p.alerts.filter((a) => a.id !== id);
      return "Alert removed.";
    });
  }

  rearmAlert(id) {
    return this.edit((p) => {
      const alert = p.alerts.find((a) => a.id === id);
      if (alert) alert.fired = null;
      return "Alert re-armed.";
    });
  }

  /** After a round: notify once for each armed alert whose fresh quote meets it, then mark it fired. */
  checkAlerts() {
    const hits = this.preferences.alerts.filter((a) => a.fired === null && !this.errors[a.symbol]
      && alertTriggered(a, this.quotes[a.symbol]));
    if (!hits.length) return;
    for (const alert of hits) {
      try { this.host.notify?.(alert, this.quotes[alert.symbol]); } catch { /* a toast failing must not stop the loop */ }
    }
    // Saved without a revision bump: this is bookkeeping, not an edit that should restart the round.
    const saved = readPreferences(this.host.load());
    const now = this.host.now();
    for (const alert of saved.alerts) if (hits.some((h) => h.id === alert.id)) alert.fired = now;
    this.host.save(saved);
    this.adopt(saved);
  }

  remove(symbol) {
    return this.edit((p) => {
      if (!p.symbols.includes(symbol)) return `${symbol} is not on your watchlist.`;
      p.symbols = p.symbols.filter((s) => s !== symbol);
      p.alerts = p.alerts.filter((a) => a.symbol !== symbol);
      return `Removed ${symbol}.`;
    });
  }

  pause(paused) {
    return this.edit((p) => {
      p.paused = paused;
      return paused ? "Automatic refresh paused." : "Automatic refresh resumed.";
    });
  }

  /** One round now, also while paused; a Yahoo cooldown still holds for stocks. */
  refreshNow() {
    this.manual = true;
    this.poke();
  }

  stop() {
    this.stopped = true;
    this.revision++;
    this.poke();
  }

  poke() {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  /** Picks up another copy's edit of the shared list at once (the main view calls it on render). */
  sync() {
    const preferences = readPreferences(this.host.load());
    if (JSON.stringify(preferences) === JSON.stringify(this.preferences)) return false;
    this.adopt(preferences);
    this.revision++;
    this.dirty = true;
    this.poke();
    return true;
  }

  adopt(preferences) {
    this.preferences = preferences;
    const keep = new Set(preferences.symbols);
    for (const record of [this.quotes, this.errors]) {
      for (const key of Object.keys(record)) if (!keep.has(key)) delete record[key];
    }
  }

  /** Runs until stop(). Each round starts the interval after the previous one ends. */
  async run() {
    while (!this.stopped) {
      const manual = this.manual;
      this.manual = false;
      this.dirty = false;
      // Another copy may have edited the shared list.
      this.adopt(readPreferences(this.host.load()));
      const due = manual || (!this.preferences.paused && this.preferences.symbols.length > 0);
      if (due) {
        await this.round(manual);
        if (!this.stopped) this.checkAlerts();
      }
      if (this.stopped) return;
      this.host.changed();
      if (this.manual || this.dirty) continue;
      const idle = this.preferences.paused || !this.preferences.symbols.length;
      await new Promise((resolve) => {
        this.wake = resolve;
        if (!idle) this.host.sleep(this.intervalMs).then(resolve);
      });
      this.wake = null;
    }
  }

  async round(manual) {
    const revision = this.revision;
    const current = () => !this.stopped && revision === this.revision;
    const symbols = this.preferences.symbols;
    this.loading = true;
    this.message = "";
    this.host.changed();
    try {
      const pairs = symbols.filter(isCryptoPair);
      for (let i = 0; i < pairs.length && current(); i += BINANCE_BATCH) {
        await this.crypto(pairs.slice(i, i + BINANCE_BATCH), current);
      }
      const fx = symbols.filter(isOandaSymbol);
      for (const symbol of fx) {
        if (!current()) return;
        try {
          const quote = decodeOanda(symbol, await this.get(oandaUrl(symbol)), this.host.now());
          if (!current()) return;
          this.quotes[symbol] = quote;
          delete this.errors[symbol];
        } catch (error) {
          if (!current()) return;
          this.errors[symbol] = error instanceof QuoteError ? error.message : "Could not reach OANDA.";
        }
        this.host.changed();
      }
      const tickers = symbols.filter((s) => !isCryptoPair(s) && !isOandaSymbol(s));
      if (!tickers.length || !current()) return;
      if (this.host.now() < this.retryAt) {
        // Pairs keep their cadence through a Yahoo cooldown; stocks wait it out.
        this.message = `Yahoo rate limited requests. Retry after ${Math.ceil((this.retryAt - this.host.now()) / 1000)}s.`;
        return;
      }
      for (const [index, symbol] of tickers.entries()) {
        const wait = YAHOO_SPACING_MS - (this.host.now() - this.lastYahooAt);
        if (wait > 0) await this.host.sleep(wait);
        if (!current()) return;
        this.lastYahooAt = this.host.now();
        try {
          const response = await this.get(yahooUrl(symbol));
          if (!current()) return;
          this.quotes[symbol] = decodeYahoo(symbol, response, this.host.now());
          delete this.errors[symbol];
        } catch (error) {
          if (!current()) return;
          this.errors[symbol] = error instanceof QuoteError ? error.message : "Could not reach Yahoo Finance.";
          if (error instanceof QuoteError && error.retryAfterMs !== undefined) {
            this.rateFailures++;
            const backoff = Math.min(900_000, 60_000 * 2 ** Math.min(this.rateFailures - 1, 4));
            this.retryAt = this.host.now() + Math.max(backoff, error.retryAfterMs);
            this.message = "Yahoo rate limited requests. Automatic retries are delayed.";
            for (const rest of tickers.slice(index + 1)) this.errors[rest] = "Refresh deferred: Yahoo rate limited requests.";
            return;
          }
        }
        this.host.changed();
      }
      if (current()) { this.rateFailures = 0; this.retryAt = 0; }
    } finally {
      this.loading = false;
    }
  }

  async get(url) {
    const response = await this.host.fetch(url);
    return { status: response.status, ok: response.ok, text: await response.text() };
  }

  /** One request per batch; an unknown pair fails the batch, so then ask pair by pair. */
  async crypto(pairs, current) {
    const fetchPairs = async (list) => {
      const response = await this.get(binanceUrl(list));
      if (!current()) return;
      const quotes = decodeBinance(list, response, this.host.now());
      for (const pair of list) {
        if (quotes[pair]) {
          // Keep the last line until a new one arrives.
          quotes[pair].series = this.quotes[pair]?.series ?? [];
          this.quotes[pair] = quotes[pair];
          delete this.errors[pair];
        } else this.errors[pair] = "Binance returned no quote for this pair.";
      }
    };
    const fail = (list, error) => {
      for (const pair of list) this.errors[pair] = error instanceof QuoteError ? error.message : "Could not reach Binance.";
    };
    try {
      await fetchPairs(pairs);
    } catch (error) {
      if (!current()) return;
      if (error instanceof QuoteError && error.invalidSymbol && pairs.length > 1) {
        for (const pair of pairs) {
          if (!current()) return;
          try { await fetchPairs([pair]); } catch (cause) { if (current()) fail([pair], cause); }
        }
      } else fail(pairs, error);
    }
    if (!current()) return;
    this.host.changed();
    // The 24-hour line, one request a pair; a failure only leaves the line as it was.
    for (const pair of pairs) {
      if (!current()) return;
      if (!this.quotes[pair]) continue;
      try {
        const series = decodeKlines(await this.get(binanceKlinesUrl(pair)));
        if (current() && this.quotes[pair]) this.quotes[pair].series = series;
      } catch { /* The quote itself is fine. */ }
    }
    if (current()) this.host.changed();
  }
}
