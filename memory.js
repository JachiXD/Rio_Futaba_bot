// Persistent memory for Yae.
//
// Two separate stores, on purpose:
//   • conversation turns — every message, in order, with its conversation id
//   • long-term facts    — a small, curated set of things worth keeping
// plus a compact rolling summary written by her online brain.
//
// IndexedDB is the primary store (large, survives refreshes and restarts) and
// localStorage is a fallback for browsers or private modes that refuse it.
// Nothing here ever holds a key or a credential.

const DB_NAME = 'riko-local';
const DB_VERSION = 2;
const TURNS = 'turns';
const FACTS = 'facts';
const META = 'meta';
const TURN_LIMIT = 600;
const FACT_LIMIT = 120;

const LS = {
  turns: 'riko.turns.v3',
  facts: 'riko.facts.v3',
  meta: 'riko.meta.v3',
  legacyTurns: 'riko.turns.v2',
  legacyFacts: 'riko.facts.v2',
  legacyChat: 'riko.chat.v1',
  legacyMem: 'riko.memory.v1',
};

const STOP = new Set([
  'the', 'and', 'but', 'that', 'this', 'with', 'have', 'just', 'like', 'what', 'your', 'you',
  'about', 'really', 'very', 'much', 'some', 'from', 'they', 'them', 'then', 'there', 'here',
  'would', 'could', 'should', 'does', 'did', 'was', 'were', 'been', 'being', 'for', 'are',
  'not', 'can', 'will', 'how', 'why', 'who', 'when', 'where', 'all', 'any', 'get', 'got',
  'its', "it's", 'i', 'me', 'my', 'we', 'us', 'is', 'it', 'to', 'of', 'in', 'on', 'at', 'a',
  'an', 'as', 'so', 'if', 'or', 'do', 'be', 'he', 'she', 'his', 'her', 'am',
]);

function readLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLS(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: the in-memory copy still works this session */
  }
}

function validTurn(t) {
  return t && typeof t.text === 'string' && t.text.trim() && (t.role === 'user' || t.role === 'riko');
}

function validFact(f) {
  return f && typeof f.text === 'string' && f.text.trim() && typeof f.id === 'string';
}

const norm = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[.!?…]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function tokens(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9'\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
}

function dedupeFacts(facts) {
  const seen = new Set();
  return facts.filter((f) => {
    const key = norm(f.text);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export class Memory {
  constructor() {
    this.turns = [];
    this.facts = [];
    this.summary = '';
    this.summaryAt = 0;
    this.conversationId = '';
    this.seq = 0;
    this.db = null;
    this.kind = 'memory';
    this.ready = false;
  }

  async init() {
    try {
      this.db = await openDB();
      this.kind = 'indexeddb';
      this.turns = await this.#all(TURNS);
      this.facts = await this.#all(FACTS);
      const meta = await this.#all(META);
      this.#applyMeta(meta);
    } catch (err) {
      console.warn('[memory] IndexedDB unavailable, using localStorage', err);
      this.kind = 'localstorage';
      this.turns = readLS(LS.turns, []);
      this.facts = readLS(LS.facts, []);
      this.#applyMeta(readLS(LS.meta, []));
    }

    if (!Array.isArray(this.turns)) this.turns = [];
    if (!Array.isArray(this.facts)) this.facts = [];

    this.turns = this.turns
      .filter(validTurn)
      .map((t, i) => ({
        id: t.id || `${t.at || 0}-${i}`,
        cid: t.cid || 'legacy',
        role: t.role,
        text: t.text,
        en: typeof t.en === 'string' ? t.en : t.role === 'riko' ? displayEnglish(t.text) : t.text,
        at: Number(t.at) || 0,
        seq: Number.isFinite(t.seq) ? t.seq : i,
      }))
      .sort((a, b) => a.at - b.at || a.seq - b.seq)
      .slice(-TURN_LIMIT);

    this.facts = dedupeFacts(this.facts.filter(validFact)).slice(0, FACT_LIMIT);
    this.seq = Math.max(this.seq, this.turns.reduce((m, t) => Math.max(m, t.seq), 0) + 1);

    if (!this.conversationId) {
      this.conversationId = newId();
      await this.#setMeta('conversationId', this.conversationId);
    }

    await this.#migrateLegacy();
    this.ready = true;
    return this;
  }

  #applyMeta(rows) {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || !row.key) continue;
      if (row.key === 'conversationId') this.conversationId = String(row.value || '');
      if (row.key === 'summary') this.summary = String(row.value || '');
      if (row.key === 'summaryAt') this.summaryAt = Number(row.value) || 0;
      if (row.key === 'seq') this.seq = Number(row.value) || 0;
    }
  }

  async #migrateLegacy() {
    if (this.turns.length || this.facts.length) return;

    // v2 stores (the previous build) kept turns and facts under other keys/stores.
    let oldTurns = readLS(LS.legacyTurns, []);
    if (!Array.isArray(oldTurns) || !oldTurns.length) oldTurns = readLS(LS.legacyChat, []);
    for (const t of Array.isArray(oldTurns) ? oldTurns : []) {
      if (t && typeof t.text === 'string' && (t.role === 'user' || t.role === 'riko')) {
        await this.addTurn(t.role, t.text, { at: t.at });
      }
    }

    let oldFacts = readLS(LS.legacyFacts, []);
    if (!Array.isArray(oldFacts) || !oldFacts.length) oldFacts = readLS(LS.legacyMem, []);
    for (const f of Array.isArray(oldFacts) ? oldFacts : []) {
      if (f && typeof f.text === 'string') await this.addFact(f.text, { source: 'legacy' });
    }
  }

  #all(store) {
    return new Promise((resolve, reject) => {
      const req = this.db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  #put(store, value) {
    if (!this.db) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  #delete(store, key) {
    if (!this.db) return Promise.resolve();
    return new Promise((resolve) => {
      const tx = this.db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  #clear(store) {
    if (!this.db) return Promise.resolve();
    return new Promise((resolve) => {
      const tx = this.db.transaction(store, 'readwrite');
      tx.objectStore(store).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async #setMeta(key, value) {
    const row = { key, value };
    if (this.db) await this.#put(META, row);
    else {
      const rows = readLS(LS.meta, []);
      writeLS(LS.meta, [...(Array.isArray(rows) ? rows.filter((r) => r.key !== key) : []), row]);
    }
  }

  /* ── conversation ── */

  /** A new conversation id. History is kept; this only groups new messages. */
  startConversation() {
    this.conversationId = newId();
    this.#setMeta('conversationId', this.conversationId).catch(() => {});
    return this.conversationId;
  }

  async addTurn(role, text, { en = '', ja = '', at = 0 } = {}) {
    const body = String(text || '').replace(/\s+/g, ' ').trim();
    if (!body || (role !== 'user' && role !== 'riko')) return null;
    const time = Number(at) || Date.now();
    const turn = {
      id: `${time}-${this.seq}-${Math.random().toString(36).slice(2, 7)}`,
      cid: this.conversationId || 'legacy',
      role,
      text: body,
      en: String(en || (role === 'riko' ? displayEnglish(body) : body)).trim(),
      ja: String(ja || '').trim(),
      at: time,
      seq: this.seq++,
    };
    this.turns.push(turn);
    if (this.turns.length > TURN_LIMIT) this.turns = this.turns.slice(-TURN_LIMIT);
    if (this.db) await this.#put(TURNS, turn).catch(() => {});
    else writeLS(LS.turns, this.turns);
    this.#setMeta('seq', this.seq).catch(() => {});
    return turn;
  }

  recentTurns(count = 12) {
    return this.turns.slice(-count);
  }

  /** Every stored turn, oldest first. */
  allTurns() {
    return this.turns.slice();
  }

  /** Clears the conversation only; long-term memory is untouched. */
  async clearTurns() {
    this.turns = [];
    await this.#clear(TURNS);
    writeLS(LS.turns, []);
    this.startConversation();
  }

  /* ── long-term memory ── */

  async addFact(text, { source = 'auto', category = 'fact', supersedes = '' } = {}) {
    const body = String(text || '').replace(/\s+/g, ' ').trim();
    if (!body) return null;

    // An updated version of something already known replaces it in place.
    if (supersedes) {
      const old = this.facts.find((f) => norm(f.text) === norm(supersedes));
      if (old) {
        await this.updateFact(old.id, body, category);
        return this.facts.find((f) => f.id === old.id) || null;
      }
    }

    const key = norm(body);
    const existing = this.facts.find((f) => norm(f.text) === key);
    if (existing) return null;

    const fact = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      text: body,
      category,
      source,
      at: Date.now(),
      used: 0,
    };
    this.facts.unshift(fact);
    this.facts = this.facts.slice(0, FACT_LIMIT);
    if (this.db) await this.#put(FACTS, fact).catch(() => {});
    else writeLS(LS.facts, this.facts);
    return fact;
  }

  async updateFact(id, text, category) {
    const fact = this.facts.find((f) => f.id === id);
    if (!fact) return null;
    const body = String(text || '').replace(/\s+/g, ' ').trim();
    if (!body) return this.deleteFact(id);
    fact.text = body;
    if (category) fact.category = category;
    fact.at = Date.now();
    if (this.db) await this.#put(FACTS, fact).catch(() => {});
    else writeLS(LS.facts, this.facts);
    return fact;
  }

  async deleteFact(id) {
    this.facts = this.facts.filter((f) => f.id !== id);
    await this.#delete(FACTS, id);
    writeLS(LS.facts, this.facts);
  }

  async clearFacts() {
    this.facts = [];
    await this.#clear(FACTS);
    writeLS(LS.facts, []);
  }

  async setSummary(text) {
    const body = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 900);
    this.summary = body;
    this.summaryAt = Date.now();
    await this.#setMeta('summary', body);
    await this.#setMeta('summaryAt', this.summaryAt);
  }

  topFacts(limit = 18) {
    return this.facts.slice(0, limit).map((f) => f.text);
  }

  /**
   * The facts worth putting in front of her for this message. Ranked by how
   * much they overlap what is being talked about, with a small recency lift, so
   * an old memory stays reachable without every fact being sent every time.
   */
  relevantFacts(query = '', { limit = 16 } = {}) {
    if (!this.facts.length) return [];
    const recentUser = this.turns
      .filter((t) => t.role === 'user')
      .slice(-4)
      .map((t) => t.text)
      .join(' ');
    const wanted = new Set([...tokens(query), ...tokens(recentUser)]);
    const now = Date.now();

    const scored = this.facts.map((fact) => {
      const words = new Set(tokens(fact.text));
      let overlap = 0;
      for (const word of wanted) if (words.has(word)) overlap += 1;
      const ageDays = Math.max(0, (now - (fact.at || now)) / 86400000);
      const recency = Math.max(0, 2 - ageDays / 30);
      return { fact, score: overlap * 3 + recency + (fact.source === 'manual' ? 1 : 0) };
    });

    scored.sort((a, b) => b.score - a.score || (b.fact.at || 0) - (a.fact.at || 0));
    return scored
      .filter((entry, index) => entry.score > 0.5 || index < 4)
      .slice(0, limit)
      .map((entry) => entry.fact.text);
  }

  get stats() {
    return {
      turns: this.turns.length,
      facts: this.facts.length,
      conversations: new Set(this.turns.map((t) => t.cid)).size,
      summary: this.summary.length,
      storage: this.kind,
      conversationId: this.conversationId,
    };
  }

  /** Everything the person owns, as a plain JSON document. */
  exportData() {
    return {
      version: 3,
      app: 'yae',
      exportedAt: new Date().toISOString(),
      conversationId: this.conversationId,
      summary: this.summary,
      facts: this.facts.map(({ id, text, category, source, at }) => ({ id, text, category, source, at })),
      turns: this.turns.map(({ id, cid, role, text, en, at }) => ({ id, cid, role, text, en, at })),
    };
  }
}

/** The English half of a stored "Japanese ||| English" line. */
function displayEnglish(text) {
  const raw = String(text || '');
  const parts = [];
  for (const line of raw.split(/\n/)) {
    const halves = line.split('|||');
    const en = halves.length > 1 ? halves[1] : line;
    const clean = en.replace(/\s+/g, ' ').trim();
    if (clean) parts.push(clean);
  }
  return parts.join(' ') || raw;
}

function newId() {
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function openDB() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('no indexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TURNS)) db.createObjectStore(TURNS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(FACTS)) db.createObjectStore(FACTS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('indexedDB blocked'));
  });
}
