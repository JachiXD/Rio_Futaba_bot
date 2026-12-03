/**
 * Groq, reached through the proxy. This is her only brain.
 *
 * `reply(messages, { signal })` is an async iterator of segments, and a segment
 * is one sentence of her speech with its English subtitle:
 *
 *     { ja: 'やっと来た。', en: 'Finally.' }
 *
 * The pairing is done on the server, because a half line must never reach the
 * page: the Japanese is spoken and the English is shown, always together. The
 * key lives on the server; this only ever sees text.
 *
 * There is no offline brain behind this. When the server is unreachable the
 * caller is told, and the page shows a connection error with a retry.
 */

const DEFAULT_ENDPOINT = 'https://site-43c53528988b4cca8ce63dd3cac24b06.freebuff.page';

export class GroqBrain {
  constructor({ endpoint = DEFAULT_ENDPOINT, onStatus } = {}) {
    this.endpoint = endpoint.replace(/\/$/, '');
    this.onStatus = onStatus;
    this.ready = false;
    this.loading = false;
    this.model = null;
    this.reason = null;
  }

  /** Ask the proxy what it is configured with. Cheap, and never sends a key. */
  async prepare() {
    if (this.loading) return this.ready;
    this.loading = true;
    try {
      const res = await fetch(`${this.endpoint}/api/health`, { cache: 'no-store' });
      const info = await res.json().catch(() => ({}));
      this.ready = res.ok && info.groq === true;
      this.model = info.model || null;
      this.reason = this.ready ? null : info.error || 'her online brain is not configured on the server';
    } catch (err) {
      this.ready = false;
      this.reason = 'the reply server is unreachable';
      console.warn('[groq] health check failed', err);
    } finally {
      this.loading = false;
    }
    if (!this.ready) this.onStatus?.(this.reason);
    return this.ready;
  }

  /**
   * Stream a reply as Japanese + English segments.
   * Errors are thrown: the caller reports a connection problem, it does not
   * fall back to another brain.
   */
  async *reply(messages, { signal } = {}) {
    if (!this.ready && !(await this.prepare())) {
      throw new Error(this.reason || 'her online brain is not ready');
    }

    let res;
    try {
      res = await fetch(`${this.endpoint}/api/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ messages, stream: true }),
        signal,
        cache: 'no-store',
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      this.ready = false;
      this.reason = 'the reply server could not be reached';
      throw new Error(this.reason);
    }

    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.json()).error || '';
      } catch {
        /* ignore */
      }
      if (res.status === 429) {
        const wait = res.headers.get('Retry-After') || '';
        throw new Error(wait ? `she is being rate limited, try again in ${wait} seconds` : 'she is being rate limited right now');
      }
      if (res.status === 503) {
        this.ready = false;
        this.reason = detail || 'her online brain is not configured on the server';
        throw new Error(this.reason);
      }
      throw new Error(detail || `the reply server answered ${res.status}`);
    }
    if (!res.body) throw new Error('the reply server returned no body');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let payload;
          try {
            payload = JSON.parse(data);
          } catch {
            continue;
          }
          if (payload.error) throw new Error(payload.error);
          if (payload.ja && payload.en) yield { ja: payload.ja, en: payload.en, mood: payload.mood };
          else if (payload.en) yield { ja: '', en: payload.en, mood: payload.mood };
        }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  /**
   * Asks her server's brain to turn recent exchange into durable memories and
   * a compact summary. Read/write of local memory stays in the page; this only
   * decides what is worth keeping.
   */
  async extractMemory({ turns = [], facts = [], summary = '' } = {}) {
    if (!this.ready && !(await this.prepare())) throw new Error(this.reason || 'her online brain is not ready');
    const res = await fetch(`${this.endpoint}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turns, facts, summary }),
      cache: 'no-store',
    });
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.json()).error || '';
      } catch {
        /* ignore */
      }
      throw new Error(detail || `the memory server answered ${res.status}`);
    }
    const data = await res.json().catch(() => ({}));
    return {
      facts: Array.isArray(data.facts) ? data.facts : [],
      summary: typeof data.summary === 'string' ? data.summary : '',
    };
  }
}
