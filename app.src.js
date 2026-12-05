// Riko's app loop: ears → brain → voice → body, with states driven by real events.
//
// Nothing in here marks her as "speaking" on its own. The voice engine reports
// playback start, and only then does the UI and the avatar switch to speaking.
//
// Her speech is Japanese and her subtitles are English. The two travel together
// as segments from her server, so nothing can be said without being read.

import { Avatar } from './avatar.js?v=48';
import { Ears } from './ears.js?v=29';
import { Memory } from './memory.js?v=30';
import { buildMessages } from './brain.js?v=32';
import { GroqBrain } from './groq-brain.js?v=32';
import { FishVoice } from './fish-voice.js?v=31';
import { Persona, getJealousy, setJealousy, JEALOUSY_LABELS, jealousyIndex } from './persona.js?v=8';
import { Emotion, EMOTION_LABELS } from './emotion.js?v=1';

const $ = (id) => document.getElementById(id);

const host = $('scene');
const micBtn = $('mic');
const kbBtn = $('kb');
const settingsBtn = $('settings');
const newTabLink = $('newtab');
const unmuteBtn = $('unmute');
const typeForm = $('typeform');
const typed = $('typed');
const statusEl = $('status');
const lineEl = $('line');
const whoEl = $('who');
const textEl = $('text');
const bootEl = $('boot');
const bootMsgEl = $('bootmsg');
const bootBarEl = $('bootbar');
const bootFillEl = $('bootfill');
const bootRetryEl = $('bootretry');
const bootSkipEl = $('bootskip');
const panelEl = $('panel');
const memListEl = $('memlist');
const memEmptyEl = $('memempty');
const connEl = $('conn');
const connMsgEl = $('connmsg');
const logEl = $('log');
const logListEl = $('loglist');

/* ── language ── */

// She speaks Japanese and subtitles herself in English. The preference is kept
// on this device so a refresh never quietly puts her back into English speech.
const LANG_PREFS = 'rio.lang.v1';
const SPEECH_LANG = 'ja-JP';

function saveLangPrefs() {
  try {
    localStorage.setItem(LANG_PREFS, JSON.stringify({ speech: 'ja', subtitles: 'en', at: Date.now() }));
  } catch {
    /* storage blocked */
  }
}

saveLangPrefs();

/* ── introductions ──
   Written as pairs so the subtitle is always the exact sentence being spoken,
   never a second, separate introduction. One is picked per page load, and not
   the same one twice in a row. */
const INTROS = [
  { ja: 'やっと来た。暇で仕方なかったんだよ、ずっと。', en: 'Finally. I was bored out of my mind, the whole time.' },
  { ja: 'こんばんは。今日はどんな一日だった?', en: 'Evening. So how was your day?' },
  { ja: 'あれ、また君だ。嫌じゃないよ、別に。', en: "Oh, it's you again. Not that I mind." },
  { ja: 'ちょうど君のこと考えてた。理由は聞かないでね。', en: "I was just thinking about you. Don't ask why." },
  { ja: '静かだね。まあ、私がしゃべればいいんだけど。', en: "It's quiet in here. Well — I can do the talking." },
  { ja: '準備できてるよ。あとは君の番。', en: "I'm ready. The rest is up to you." },
  { ja: '今日はちょっと機嫌がいいんだ。理由は秘密ね。', en: "I'm in a decent mood today. The reason's a secret." },
  { ja: '戻ってきたね。コーヒーでも持ってきてくれた?', en: 'You came back. Did you bring me coffee?' },
  { ja: '待ってたわけじゃないから。ちょっとだけ、ね。', en: "Not that I was waiting for you. ...Maybe a little." },
  { ja: 'おかえり。君がいないと、この部屋が広すぎるんだ。', en: "Welcome back. Without you this room feels too big." },
];

const INTRO_PREFS = 'rio.intro.v1';

/** One intro per load, never the same index twice running. */
function pickIntro() {
  let last = -1;
  try {
    last = Number(localStorage.getItem(INTRO_PREFS));
  } catch {
    /* storage blocked */
  }
  let index = Math.floor(Math.random() * INTROS.length);
  if (INTROS.length > 1 && index === last) {
    index = (index + 1 + Math.floor(Math.random() * (INTROS.length - 1))) % INTROS.length;
  }
  try {
    localStorage.setItem(INTRO_PREFS, String(index));
  } catch {
    /* storage blocked */
  }
  return INTROS[index];
}

/* ── state ── */

let state = 'idle';
let runToken = 0;
let bridge = null;
let abortController = null;
let lastUserText = '';
let lastUserAt = 0;
let bootDone = false;
let speakingSince = 0;
let avatarInfo = null;
// Spontaneity is paced from real activity, not from the last message alone.
let lastActivityAt = performance.now();
let soundUnlocked = false;

/* ── performance mode ── */
/* Decided before the avatar exists, because the renderer reads it when it is
   created; setting it afterwards was silently overridden. */
const WANTS_PERF = new URLSearchParams(location.search).has('perf')
  || (globalThis.matchMedia?.('(max-width: 1024px)').matches ?? false)
  || localStorage.getItem('rio.perf.v1') === '1';
globalThis.__rioWantPerf = WANTS_PERF;

let offlineFlag = false;
addEventListener('offline', () => {
  offlineFlag = true;
  setStatus('The connection dropped. Anything you type stays in the box until it is back.');
});
addEventListener('online', () => {
  offlineFlag = false;
  noteStatus('Connection is back.');
  cloud.ready = false;
});

const avatar = new Avatar(host);
// The flag is already set, but applying it here too means a ?perf load and the
// instance's own state can never disagree, whatever order boot code runs in.
if (WANTS_PERF) avatar.setPerformance(true);

// A lost GL context is recoverable on mobile; say so instead of freezing.
avatar.onContextLost = () => {
  setStatus('Her view lost the graphics context, so the browser is rebuilding it.');
};
avatar.onContextRestored = () => {
  noteStatus('Her view is back.');
};
// One emotional state for the whole character: face, status panel and debugger
// all read this object instead of each guessing from the last line of text.
const emotion = new Emotion();

// The gap between her sentences, in milliseconds. Her mood changes the rhythm
// of the delivery, which is the one part of the voice this page actually owns:
// the timbre and the reference voice stay exactly as Fish returns them.
const SPEECH_PACING = {
  neutral: 90,
  happy: 80,
  affectionate: 210,
  jealous: 150,
  annoyed: 60,
  embarrassed: 230,
  surprised: 40,
  curious: 90,
  thinking: 320,
  sad: 260,
  excited: 30,
};

// Her only voice: Fish Audio, streamed from her own server. It reports the same
// four events as the old in-page engine, so the avatar and the lip-sync are
// unchanged. There is no local engine behind it — a line that cannot be spoken
// online is reported, never substituted with a robotic device voice.
const fish = new FishVoice({
  onStart: () => {
    if (state !== 'error') setState('speaking');
    speakingSince = performance.now();
    lastProgressAt = performance.now();
  },
  onClause: (text, duration) => {
    avatar.beginClause(text, duration);
    // The viseme clock follows the audio playhead, not the frame counter.
    avatar.clauseClock = () => fish.getTiming();
  },
  onIdle: () => {},
  onStatus: (text) => {
    noteStatus(text);
    // A failed line is reported here, not silently replaced by another engine.
    if (/not answering|could not speak|not configured/i.test(text)) {
      voiceNote = text;
      setStatus(text);
      updatePanel();
    }
  },
});

// One voice face for the rest of the file. Nothing downstream needs to know
// that there is now exactly one engine.
const voice = {
  get mode() {
    return fish.ready ? 'fish' : 'none';
  },
  get ready() {
    return fish.ready;
  },
  get locked() {
    return Boolean(fish.locked);
  },
  async prepare() {
    return fish.prepare();
  },
  async reload() {
    return fish.prepare();
  },
  unlock: () => fish.unlock(),
  speak: (text, run, opts) => fish.speak(text, run, opts),
  prefetch: (text, emotion) => fish.prefetch(text, emotion),
  acknowledge: (opts) => fish.acknowledge(opts),
  timing: () => fish.getTiming(),
  stop: () => fish.stop(),
  getLevel: () => fish.getLevel(),
  isAudible: () => fish.isAudible(),
};

const memory = new Memory();
// Her personality: the mood on her face, the games she runs herself, and the
// remarks she makes into a room that has gone quiet.
const persona = new Persona();
const ears = new Ears({
  // English in, as always: she understands what you say, she just answers in
  // Japanese.
  lang: 'en-US',
  onPartial: (heard) => {
    // Hearing the person is itself an interruption: her voice stops before they
    // finish their sentence instead of talking over them until the mic button
    // is pressed again. Only the speech is stopped — the microphone session and
    // the transcript must keep going.
    if (state === 'speaking' || state === 'thinking') interruptSpeech();
    // A quiet "うん" once the person is actually talking, not the instant the
    // mic opens. It is throttled and routed around the analyser, so it never
    // moves her mouth.
    if (state === 'listening') voice.acknowledge?.();
    showLine('You', heard);
  },
  onFinal: (text) => handleUser(text),
  onListening: (listening) => {
    if (listening) {
      setState('listening');
      return;
    }
    // onend fires just before the transcript is delivered; give it a beat.
    setTimeout(() => {
      if (state === 'listening') setState('idle');
    }, 80);
  },
  onError: (err) => handleEarError(err),
});
// Her only brain: Groq, through her own server. When it cannot be reached the
// page says so and offers a retry; it never answers in her name from a local
// model or a canned fallback.
const cloud = new GroqBrain({ onStatus: (text) => noteStatus(text) });

let voiceNote = '';
let brainNote = '';
let bootSkipped = false;
let bootErrors = [];

/* ── small helpers ── */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ── error reporting ──
   Failures used to end in console.warn, which nobody sees on a phone. This
   sends one short, de-duplicated note per distinct problem to the same Worker
   that already serves her voice. No conversation text, no keys, no ids. */
const REPORT_ENDPOINT = 'https://site-43c53528988b4cca8ce63dd3cac24b06.freebuff.page/api/report';
const reportedErrors = new Set();

function reportError(kind, err) {
  try {
    const message = String(err?.message || err || '').slice(0, 300);
    const key = `${kind}:${message}`;
    if (!message || reportedErrors.has(key) || reportedErrors.size > 20) return;
    reportedErrors.add(key);
    fetch(REPORT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind,
        message,
        page: location.pathname,
        ua: String(navigator.userAgent || '').slice(0, 180),
      }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* reporting must never break the page */
  }
}

addEventListener('error', (event) => reportError('window', event.error || event.message));
addEventListener('unhandledrejection', (event) => reportError('promise', event.reason));

function setStatus(text) {
  if (statusEl) statusEl.textContent = text;
}
function noteStatus(text) {
  // Only speak over a resting Riko, never over a live state message.
  if (state === 'idle') setStatus(text);
}

function showLine(who, text) {
  if (!lineEl) return;
  whoEl.textContent = who;
  textEl.textContent = text;
  lineEl.classList.add('show');
}

function setState(next) {
  const previous = state;
  state = next;
  micBtn.className = '';
  avatar.setState(next);

  if (next === 'listening') {
    micBtn.classList.add('listening');
    micBtn.textContent = '● Listening… tap to stop';
    setStatus('Go ahead — I’m listening.');
  } else if (next === 'thinking') {
    micBtn.classList.add('thinking');
    micBtn.textContent = 'Thinking…';
    setStatus('Thinking…');
  } else if (next === 'speaking') {
    micBtn.textContent = '■ Tap to interrupt';
    setStatus('Rio is talking.');
  } else if (next === 'error') {
    micBtn.textContent = '🎙 Tap to talk';
  } else {
    micBtn.textContent = '🎙 Tap to talk';
    setStatus('Press the mic and say hi.');
  }

  if (previous === 'speaking' && next !== 'speaking') speakingSince = 0;
}

function showError(message) {
  setState('error');
  setStatus(message);
  clearTimeout(showError.timer);
  showError.timer = setTimeout(() => {
    if (state === 'error') setState('idle');
  }, 3200);
}

/* ── her opening line ── */

let pendingIntro = null;

/**
 * voice.unlock(), with a guard. On a page nobody has touched yet the AudioContext
 * is suspended, and resuming it can leave the promise pending for good instead
 * of rejecting. Waiting on that would cost her the whole hello, so the wait is
 * bounded and a blocked context is reported as "not yet".
 */
async function unlockVoice(timeout = 900) {
  const ok = await Promise.race([
    voice.unlock().catch(() => false),
    delay(timeout).then(() => false),
  ]);
  if (ok === true) soundUnlocked = true;
  return ok === true;
}

/** Speaks one of her introductions in Japanese, with its English line beside it. */
async function playIntro(intro) {
  showLine('Rio', intro.en);
  const ok = await unlockVoice();
  if (!ok) {
    // Browsers hold audio until the page is touched. Keep her subtitle up and
    // say the line the moment that touch arrives.
    pendingIntro = intro;
    if (unmuteBtn) unmuteBtn.hidden = false;
    setStatus('Tap anywhere and I’ll say hello out loud.');
    return;
  }
  pendingIntro = null;
  if (unmuteBtn) unmuteBtn.hidden = true;
  const run = ++runToken;
  bridge?.cancel();
  bridge = null;
  if (avatar.ready) avatar.greet();
  try {
    await voice.speak(intro.ja, run);
  } catch (err) {
    console.warn('[intro] voice failed', err);
  }
  if (run === runToken) {
    avatar.endSpeech();
    if (state === 'speaking' || state === 'thinking') setState('idle');
  }
}

function sayIntro() {
  playIntro(pickIntro());
}

/** After the first tap or key, deliver the hello that was held back. */
function resumeIntro() {
  if (!pendingIntro) return;
  const intro = pendingIntro;
  pendingIntro = null;
  playIntro(intro);
}

/**
 * Speaks a short exchange that did not come from her server: a game turn, a
 * spontaneous remark. Same path as a reply — Japanese to the voice, English to
 * the subtitle, one bridge, so two of her lines can never overlap.
 */
function speakPairs(pairs, { mood = null, remember = true } = {}) {
  const list = (pairs || []).filter((p) => p && p.en);
  if (!list.length) return;

  const run = ++runToken;
  abortController?.abort();
  abortController = null;
  bridge?.cancel();
  voice.stop();
  ears.cancel();
  avatar.endSpeech();

  const speech = new SpeechBridge(run, () => {
    if (run !== runToken) return;
    avatar.endSpeech();
    if (state === 'speaking' || state === 'thinking') setState('idle');
  });
  bridge = speech;

  let full = '';
  for (const item of list) {
    full = full ? `${full} ${item.en}` : item.en;
    showLine('Rio', full);
    if (item.ja) speech.push(item.ja);
  }
  speech.finish();

  const english = full.trim();
  // Mood and gestures are read off the English, because that is the half this
  // file can understand without its own Japanese tokeniser.
  avatar.readTextEmotion(english);
  if (mood) avatar.applyMood(mood, 6);
  lastActivityAt = performance.now();

  if (remember) {
    const joined = list.map((p) => (p.ja ? `${p.ja} ||| ${p.en}` : p.en)).join('\n');
    memory.addTurn('riko', joined, { en: english }).then(appendHistory).catch(() => {});
  }
}

/* ── boot ── */

function bootStatus(text) {
  if (bootMsgEl) bootMsgEl.textContent = text;
}
function bootProgress(ratio, file) {
  if (!bootBarEl) return;
  bootBarEl.hidden = false;
  bootFillEl.style.width = `${Math.round(clamp(ratio, 0, 1) * 100)}%`;
  if (file) bootStatus(`Preparing her voice… (${String(file).split('/').pop()})`);
}
function bootClearProgress() {
  if (!bootBarEl) return;
  bootBarEl.hidden = true;
  bootFillEl.style.width = '0%';
}

function finishBoot() {
  if (bootDone) return;
  bootDone = true;
  bootEl?.classList.add('gone');
  setState('idle');
  // Her hello is spoken, not printed: the Japanese goes to the voice and the
  // English goes on screen beside it.
  sayIntro();

  if (bootErrors.length) {
    setStatus(bootErrors[0]);
  } else if (bootSkipped) {
    setStatus('Her voice is still being checked. You can type to her now.');
  } else if (voice.mode === 'none') {
    setStatus('Her online voice is unavailable right now. Her words still appear on screen.');
  } else if (!cloud.ready) {
    setStatus('Her online brain is unreachable. Check the connection and try again.');
  } else {
    setStatus('Press the mic and say hi.');
  }
  updatePanel();
  renderHistory();
}

async function bootSequence() {
  bootStatus('Loading her model…');
  bootProgress(0.02);

  const avatarTask = avatar
    .load('./rio_optimized.vrm', (p) => bootProgress(0.02 + clamp(p, 0, 1) * 0.43))
    .then((info) => {
      avatarInfo = info;
      bootProgress(0.45);
    })
    .catch((err) => {
      console.error('[avatar]', err);
      bootErrors.push('Her model did not load. Check that rio_optimized.vrm is next to index.html.');
      bootStatus('Her model did not load.');
      if (bootBarEl) bootBarEl.hidden = true;
      if (bootMsgEl) {
        bootMsgEl.innerHTML = 'Her model did not load.<small>rio_optimized.vrm is missing or blocked — check the console.</small>';
      }
      if (bootSkipEl) bootSkipEl.hidden = false;
    });

  const memoryTask = memory.init().catch((err) => {
    console.warn('[memory]', err);
  });

  // Ask her server what it can do, in parallel with the model load. A failure
  // here must never stall the boot, so it resolves to false.
  const cloudTask = cloud.prepare().catch(() => false);

  await Promise.all([avatarTask, memoryTask, cloudTask]);
  if (!avatar.ready) {
    // Without a body there is nothing to animate; stop here but keep the page usable.
    bootDone = true;
    if (bootSkipEl) bootSkipEl.hidden = true;
    return;
  }

  bootStatus('Checking her voice…');
  const voiceReady = voice.prepare();
  const winner = await Promise.race([
    voiceReady.then(() => 'ready').catch(() => 'failed'),
    delay(15000).then(() => 'timeout'),
  ]);

  if (winner === 'timeout' && !bootSkipped) {
    bootStatus('Her voice service is slow to answer — you can start now.');
    if (bootSkipEl) bootSkipEl.hidden = false;
  }

  bootProgress(1);
  bootStatus('Ready.');
  finishBoot();
}

bootSkipEl?.addEventListener('click', () => {
  bootSkipped = true;
  finishBoot();
});

bootRetryEl?.addEventListener('click', async () => {
  bootStatus('Trying her voice again…');
  bootClearProgress();
  bootRetryEl.hidden = true;
  try {
    await voice.reload();
    bootStatus(voice.ready ? 'Her voice is ready.' : 'Her voice service is still not answering.');
    bootProgress(1);
    noteStatus(voice.ready ? 'Her voice is ready now.' : 'Her online voice is still unavailable.');
  } catch (err) {
    bootStatus('Her voice still will not answer. Text still works.');
  }
  updatePanel();
});

/* ── the loop ── */

const clock = { last: performance.now() };
let lastLowLevel = 0;

// Background tabs keep the audio context alive but throttled; resuming it on
// return is what stops the first sentence after a tab switch from being silent.
document.addEventListener('visibilitychange', () => {
  clock.last = performance.now();
  avatar.paused = document.hidden;
  if (!document.hidden) voice.unlock().catch(() => {});
});
// Leaving the page must not leave a clip playing on iOS, where audio survives
// the navigation for a moment.
addEventListener('pagehide', () => voice.stop());
// Any sign of progress (a token, a clause, real audio) resets this clock, so a
// stall can be told apart from a slow answer.
let lastProgressAt = performance.now();

function frame(now) {
  requestAnimationFrame(frame);
  // The measured gap, before it is clamped for the simulation: the quality
  // governor has to see the real frame time, not the 50 ms ceiling.
  const rawDt = Math.max(0.001, (now - clock.last) / 1000);
  clock.last = now;

  // A hidden tab is paused outright: no simulation, no draw, no battery. The
  // audio context keeps its own playhead, so nothing drifts while she waits.
  if (document.hidden) return;

  const dt = Math.min(0.05, rawDt);
  const level = voice.getLevel();
  avatar.update(dt, level);
  avatar.render();
  // Real frame time decides whether the resolution should step down or up.
  avatar.observeFrame(rawDt);

  // State must follow sound, not intent. If the next sentence is still being
  // synthesised, she is not speaking: she is thinking about the next words.
  // The old build showed "speaking" through these silent gaps, which is exactly
  // the "she says she's talking but there's no sound" bug.
  if (state === 'speaking') {
    const live = voice.isAudible();
    if (!live) {
      if (!lastLowLevel) lastLowLevel = now;
      else if (now - lastLowLevel > 900) {
        lastLowLevel = 0;
        setState('thinking');
        setStatus('Getting her next words ready…');
      }
    } else {
      lastLowLevel = 0;
    }
  } else {
    lastLowLevel = 0;
  }

  // Nothing may sit in thinking forever: a hung model, a blocked audio context
  // or a dead network all end here instead of spinning indefinitely.
  if (state === 'thinking' && now - lastProgressAt > 45000) {
    lastProgressAt = now;
    bridge?.cancel();
    bridge = null;
    abortController?.abort();
    avatar.endSpeech();
    setState('idle');
    setStatus('That answer took too long, so I stopped waiting on it. Ask me again?');
  }

  // She is company, not a notification: into a quiet page, only now and then,
  // and never while the person is typing or reading her panel.
  if (bootDone) {
    const aside = persona.idleAside(now, {
      idleFor: now - lastActivityAt,
      unlocked: soundUnlocked,
      busy:
        state !== 'idle' ||
        document.hidden ||
        (typeForm && !typeForm.hidden) ||
        panelEl?.classList.contains('open'),
    });
    if (aside) speakPairs([aside], { mood: aside.mood });
  }
}

/* ── speech queue ── */

class SpeechBridge {
  constructor(run, onDrained) {
    this.run = run;
    this.onDrained = onDrained;
    this.queue = [];
    this.running = false;
    this.done = false;
    this.cancelled = false;
  }

  push(text) {
    const sentence = clean(text);
    if (!sentence || this.cancelled) return;
    this.queue.push(sentence);
    // If she is already speaking, this sentence can be fetched now instead of
    // when the current one ends; that is where the dead air between clauses
    // used to be.
    if (this.running) voice.prefetch(sentence, emotion.active());
    this.#pump();
  }

  finish() {
    this.done = true;
    this.#settle();
  }

  cancel() {
    this.cancelled = true;
    this.queue = [];
    this.done = true;
    voice.stop();
  }

  async #pump() {
    if (this.running || this.cancelled) return;
    this.running = true;
    try {
      while (this.queue.length && !this.cancelled) {
        const sentence = this.queue.shift();
        const feeling = emotion.active();
        // The next sentence is fetched while this one is playing, so the gap
        // between them is hers, not the network's.
        if (this.queue[0]) voice.prefetch(this.queue[0], feeling);
        // One failed sentence must not strand the queue or leave the UI waiting.
        try {
          await voice.speak(sentence, this.run, { emotion: feeling });
        } catch (err) {
          console.warn('[voice] sentence failed', err);
        }
        // A held breath before the next sentence, sized by how she feels. Only
        // between real sentences, and never after a cancelled run.
        const gap = SPEECH_PACING[emotion.active()] ?? SPEECH_PACING.neutral;
        if (this.queue.length && !this.cancelled && gap > 0) await delay(gap);
      }
    } finally {
      this.running = false;
      this.#settle();
    }
  }

  #settle() {
    if (this.done && !this.queue.length && !this.running && !this.cancelled) {
      this.onDrained?.();
    }
  }
}

/* ── brain ── */

/**
 * Her answer, from her online brain only. The memories and the standing summary
 * travel with the request, so she is answering with what she actually saved;
 * her personality comes from the server. A failure is thrown, never answered
 * from a local model or a canned line.
 */
async function* streamReply(userText, signal) {
  if (!cloud.ready) await cloud.prepare();
  if (!cloud.ready) throw new Error(cloud.reason || 'her online brain is unavailable');

  const messages = buildMessages({
    facts: memory.relevantFacts(userText),
    summary: memory.summary,
    turns: memory.recentTurns(14),
    userText,
    note: persona.promptNote(),
  });

  yield* cloud.reply(messages, { signal });
}

/**
 * After a reply, her brain decides what is worth keeping. Nothing from the
 * conversation is stored as a "memory" verbatim: it either becomes one short
 * durable note, replaces an outdated one, or is dropped.
 */
let turnsSinceMemory = 0;

async function updateLongTermMemory() {
  if (!cloud.ready) return;
  // Her own turns are sent as the English subtitle: the extractor only needs
  // the meaning, not the Japanese she happened to speak it in.
  const turns = memory
    .recentTurns(20)
    .map((t) => ({ role: t.role, text: t.role === 'riko' ? t.en || t.text : t.text }));
  if (!turns.length) return;
  const facts = memory.facts.map((f) => ({ id: f.id, text: f.text }));
  try {
    const result = await cloud.extractMemory({ turns, facts, summary: memory.summary });
    let changed = false;
    for (const fact of result.facts.slice(0, 6)) {
      const text = String(fact?.text || '').trim();
      if (!text) continue;
      const saved = await memory.addFact(text, {
        source: 'ai',
        category: String(fact.category || 'fact'),
        supersedes: String(fact.supersedes || ''),
      });
      if (saved) changed = true;
    }
    if (result.summary && result.summary !== memory.summary) {
      await memory.setSummary(result.summary);
      changed = true;
    }
    if (changed) renderFacts();
  } catch (err) {
    // Memory upkeep is best-effort; a failed update must not affect the chat.
    console.warn('[memory] update failed', err);
  }
}

/* ── connection errors ── */

let retryAction = null;

/** A clear, retryable message. Nothing is ever answered offline in her name. */
function showConnectionError(message, { retry = null } = {}) {
  retryAction = retry;
  if (connMsgEl) connMsgEl.textContent = message;
  if (connEl) connEl.hidden = false;
  setStatus(message);
}

function clearConnectionError() {
  if (connEl) connEl.hidden = true;
  retryAction = null;
}

$('connretry')?.addEventListener('click', async () => {
  const action = retryAction;
  if (connMsgEl) connMsgEl.textContent = 'Trying again…';
  const ok = await cloud.prepare();
  voice.prepare().catch(() => {});
  updatePanel();
  if (!ok) {
    showConnectionError(cloud.reason || 'Her online brain is still unreachable.');
    return;
  }
  clearConnectionError();
  if (action) {
    lastUserText = '';
    action();
  }
});

async function handleUser(raw, { retry = false } = {}) {
  const text = clean(raw);
  if (!retry) retryAction = null;
  if (!text) {
    noteStatus('I did not catch that. Say it again?');
    return;
  }
  if (text === lastUserText && Date.now() - lastUserAt < 6000) return;
  lastUserText = text;
  lastUserAt = Date.now();
  lastProgressAt = performance.now();

  ears.cancel();
  abortController?.abort();
  bridge?.cancel();
  voice.stop();
  runToken++;

  showLine('You', text);
  setState('thinking');
  lastActivityAt = performance.now();
  persona.observeUser(text);
  emotion.consider(text, { jealousy: getJealousy(), fromUser: true });

  if (!retry) appendHistory(await memory.addTurn('user', text));

  // Games she runs herself need a referee, not a language model: the turns are
  // already written as pairs, so a game never depends on the network.
  const gameTurn = persona.route(text);
  if (gameTurn) {
    if (gameTurn.fact) await memory.addFact(gameTurn.fact, 'game');
    speakPairs(gameTurn.pairs, { mood: gameTurn.mood });
    return;
  }

  const run = runToken;
  const abort = new AbortController();
  abortController = abort;
  avatar.endSpeech();
  const speech = new SpeechBridge(run, () => {
    if (run !== runToken) return;
    avatar.endSpeech();
    if (state === 'speaking' || state === 'thinking') setState('idle');
  });
  bridge = speech;

  let full = '';
  const pairs = [];
  let spoken = 0;
  let truncated = false;

  try {
    for await (const segment of streamReply(text, abort.signal)) {
      if (run !== runToken) return;
      lastProgressAt = performance.now();
      if (segment.en) {
        full = full ? `${full} ${segment.en}` : segment.en;
        showLine('Rio', full);
      }
      if (segment.ja && segment.en) pairs.push(`${segment.ja} ||| ${segment.en}`);
      if (segment.ja) {
        spoken++;
        speech.push(segment.ja);
      }
      if (segment.truncated) {
        truncated = true;
        continue;
      }
      if (segment.mood) {
        // The brain's own mood label is evidence, not a command: the emotion
        // controller decides which state her body is actually in.
        emotion.consider(segment.en || full, { mood: segment.mood, jealousy: getJealousy() });
        avatar.applyMood(emotion.moodKey(), 5);
        persona.seeMood(segment.mood);
      }
    }

    if (run !== runToken) return;

    const subtitle = full.trim();
    if (!subtitle) throw new Error('the reply was empty');
    showLine('Rio', subtitle);
    // A reply that stops without closing punctuation was cut off, whether the
    // provider said so or not. Say it plainly instead of presenting half a
    // sentence as the whole answer.
    if (!truncated && !/[.!?…。！？~\u2019"')]$/.test(subtitle)) truncated = true;
    if (truncated) {
      noteStatus('Her answer was cut off before the end. Say "go on" and she will pick it up from here.');
    }
    // Mood and gestures are read off the English, because that is the half this
    // file can understand without its own Japanese tokeniser.
    avatar.readTextEmotion(subtitle);
    emotion.consider(subtitle, { mood: persona.finalMood(subtitle), jealousy: getJealousy(), decisive: true });
    avatar.applyMood(emotion.moodKey(), 8);
    avatar.reactTo(subtitle);
    appendHistory(await memory.addTurn('riko', pairs.length ? pairs.join('\n') : subtitle, { en: subtitle }));
    if (!spoken) noteStatus('Her voice is out of reach, so that one is on screen only.');
    speech.finish();
    clearConnectionError();

    turnsSinceMemory += 1;
    if (turnsSinceMemory >= 3) {
      turnsSinceMemory = 0;
      updateLongTermMemory();
    }
  } catch (err) {
    if (abort.signal.aborted) return;
    console.error('[reply]', err);
    speech.cancel();
    if (!spoken && !full.trim()) {
      // Nothing of her answer exists yet, so this is a connection problem, not
      // a half-finished sentence. Say so, plainly, with a retry.
      setState('idle');
      showConnectionError(
        `Her online brain is unavailable: ${String(err?.message || err)}.`,
        // The turn was already saved before the request, so a retry answers
        // that same turn instead of storing it a second time.
        { retry: () => handleUser(text, { retry: true }) },
      );
    } else {
      showError('She lost her thread halfway. Try that again?');
    }
  }
}

/* ── ears wiring ── */

const inFrame = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();

function handleEarError(err) {
  const kind = err?.kind;
  if (kind && !['nothing', 'no-speech', 'partial', 'unclear'].includes(kind)) reportError('mic', kind);
  if (kind === 'unsupported') {
    toggleType(true);
    setStatus('This browser has no speech recognition — type to her instead.');
    return;
  }
  if (kind === 'blocked') {
    offerOwnTab('The microphone is blocked here. Give the browser permission, or open her own tab.');
    toggleType(true);
    return;
  }
  if (kind === 'network') {
    setStatus('Speech recognition needs a connection in this browser. Typing works too.');
    toggleType(true);
    return;
  }
  if (kind === 'unclear' || kind === 'partial') {
    setState('idle');
    setStatus(err.heard ? `I may have misheard “${err.heard}”. Say it once more?` : 'I only caught part of that. Say it again?');
    return;
  }
  if (kind === 'nothing' || kind === 'no-speech') {
    setState('idle');
    setStatus('I did not hear anything. Try again?');
    return;
  }
  setState('idle');
  setStatus(`Microphone trouble (${kind}). Typing works too.`);
  toggleType(true);
}

function offerOwnTab(message) {
  if (newTabLink) newTabLink.hidden = false;
  if (message) setStatus(message);
}

function toggleType(force) {
  if (!typeForm) return;
  const show = force ?? typeForm.hidden;
  typeForm.hidden = !show;
  if (show) typed.focus();
}

async function startListening() {
  await ensureSound();
  if (!Ears.supported) {
    toggleType(true);
    setStatus('This browser has no speech recognition — type to her instead.');
    return;
  }
  if (inFrame) offerOwnTab('Her microphone needs her own tab — open her here and the mic will work.');
  voice.stop();
  bridge?.cancel();
  abortController?.abort();
  // However the interruption arrived, her body is put back to rest before the
  // microphone opens: no mouth left open, no lip-sync left running.
  avatar.endSpeech();
  const started = ears.start();
  if (!started) {
    toggleType(true);
  }
}

/** Stops her voice mid-sentence but leaves the microphone running. */
function interruptSpeech() {
  runToken++;
  abortController?.abort();
  abortController = null;
  bridge?.cancel();
  bridge = null;
  voice.stop();
  avatar.endSpeech();
  setState('idle');
}

function stopEverything() {
  runToken++;
  abortController?.abort();
  bridge?.cancel();
  bridge = null;
  voice.stop();
  ears.cancel();
  avatar.endSpeech();
  setState('idle');
}

async function ensureSound() {
  const ok = await unlockVoice();
  if (!ok && unmuteBtn) unmuteBtn.hidden = false;
  return ok;
}

micBtn.addEventListener('click', async () => {
  await ensureSound();
  if (state === 'speaking' || state === 'thinking') {
    stopEverything();
    setStatus('Stopped. What were you saying?');
    return;
  }
  if (state === 'listening') {
    ears.stop();
    return;
  }
  startListening();
});

unmuteBtn?.addEventListener('click', async () => {
  const ok = await unlockVoice(2500);
  if (ok) {
    unmuteBtn.hidden = true;
    noteStatus('Sound is on.');
    resumeIntro();
  }
});

kbBtn.addEventListener('click', () => toggleType());

typeForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = typed.value.trim();
  if (!text) return;
  typed.value = '';
  toggleType(false);
  await ensureSound();
  handleUser(text);
});

addEventListener('pointerdown', async () => {
  lastActivityAt = performance.now();
  if (await unlockVoice()) resumeIntro();
}, { once: true });
// Safari can suspend the audio context again after a call or a long pause, not
// only before the first gesture. Keep trying, quietly, until it is running.
const retryUnlock = async () => {
  if (!soundUnlocked) return;
  if (voice.locked) await voice.unlock().catch(() => {});
};
addEventListener('pointerdown', retryUnlock, { passive: true });
addEventListener('keydown', retryUnlock);
// Any touch at all postpones her next unprompted remark.
addEventListener('pointerdown', () => { lastActivityAt = performance.now(); }, { passive: true });
addEventListener('keydown', () => { lastActivityAt = performance.now(); });
addEventListener('keydown', async (event) => {
  if (await unlockVoice()) resumeIntro();
  if (event.key === 'Escape' && (state === 'speaking' || state === 'thinking')) {
    stopEverything();
  }
}, { once: false });

/* ── panel ── */

/* ── conversation history ── */

function renderHistory() {
  if (!logListEl) return;
  logListEl.innerHTML = '';
  const turns = memory.allTurns();
  if (!turns.length) {
    const empty = document.createElement('p');
    empty.className = 'hint';
    empty.textContent = 'No messages saved yet. Everything you say is kept here, on this device.';
    logListEl.append(empty);
    return;
  }
  for (const turn of turns) appendHistoryRow(logListEl, turn);
  logListEl.scrollTop = logListEl.scrollHeight;
}

function appendHistoryRow(list, turn) {
  if (!list || !turn) return;
  const row = document.createElement('div');
  row.className = `msg ${turn.role === 'riko' ? 'rio' : 'you'}`;

  const meta = document.createElement('span');
  meta.className = 'meta';
  const when = turn.at ? new Date(turn.at) : null;
  const stamp = when
    ? ` · ${when.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
    : '';
  meta.textContent = `${turn.role === 'riko' ? 'Rio' : 'You'}${stamp}`;

  const body = document.createElement('span');
  body.className = 'body';
  body.textContent = turn.en || turn.text;

  row.append(meta, body);
  list.append(row);
  list.scrollTop = list.scrollHeight;
}

/** Adds one message to the visible log, without re-rendering the whole list. */
function appendHistory(turn) {
  if (!turn || !logListEl) return;
  const empty = logListEl.querySelector('p.hint');
  if (empty) empty.remove();
  appendHistoryRow(logListEl, turn);
  updatePanel();
}

$('logbtn')?.addEventListener('click', () => {
  const open = !logEl?.classList.contains('open');
  logEl?.classList.toggle('open', open);
  logEl?.setAttribute('aria-hidden', String(!open));
  if (open) renderHistory();
});
$('logclose')?.addEventListener('click', () => {
  logEl?.classList.remove('open');
  logEl?.setAttribute('aria-hidden', 'true');
});
$('convopen')?.addEventListener('click', () => {
  closePanel();
  logEl?.classList.add('open');
  logEl?.setAttribute('aria-hidden', 'false');
  renderHistory();
});

const memList = memListEl;

function esc(text) {
  return String(text ?? '');
}

/** "saved 3 days ago" — facts carry `at`, so the panel can say when. */
function relativeAge(at) {
  const age = Date.now() - Number(at || 0);
  if (!Number.isFinite(age) || age <= 0) return 'saved';
  const mins = Math.floor(age / 60000);
  if (mins < 1) return 'saved just now';
  if (mins < 60) return `saved ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `saved ${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `saved ${days}d ago`;
  return `saved ${new Date(Number(at)).toLocaleDateString()}`;
}

function renderFacts() {
  if (!memList) return;
  memList.innerHTML = '';
  if (!memory.facts.length) {
    if (memEmptyEl) memEmptyEl.hidden = false;
    return;
  }
  if (memEmptyEl) memEmptyEl.hidden = true;

  for (const fact of memory.facts) {
    const item = document.createElement('li');

    const label = document.createElement('span');
    label.textContent = esc(fact.text);

    const edit = document.createElement('button');
    edit.className = 'icon';
    edit.type = 'button';
    edit.title = 'Edit';
    edit.textContent = '✎';
    edit.addEventListener('click', () => {
      const field = document.createElement('input');
      field.value = fact.text;
      item.replaceChildren(field);
      field.focus();
      field.select();
      const commit = async () => {
        await memory.updateFact(fact.id, field.value);
        renderFacts();
      };
      field.addEventListener('blur', commit);
      field.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit();
        }
        if (event.key === 'Escape') renderFacts();
      });
    });

    const remove = document.createElement('button');
    remove.className = 'icon';
    remove.type = 'button';
    remove.title = 'Forget this';
    remove.textContent = '✕';
    remove.addEventListener('click', async () => {
      await memory.deleteFact(fact.id);
      renderFacts();
    });

    item.append(label);
    // When it was saved, so an old or wrong memory is easy to spot.
    if (fact.at) {
      const when = document.createElement('time');
      when.className = 'memwhen';
      when.dateTime = new Date(fact.at).toISOString();
      when.textContent = relativeAge(fact.at);
      when.title = new Date(fact.at).toLocaleString();
      item.append(when);
    }
    item.append(edit, remove);
    memList.append(item);
  }

  // The count line has to follow an add, edit or delete too, not just the
  // moment the panel was opened.
  const countEl = $('convcount');
  if (countEl) {
    const where = memory.kind === 'indexeddb' ? 'IndexedDB' : 'localStorage';
    countEl.textContent = `${memory.turns.length} messages saved on this device · ${memory.facts.length} long-term ${memory.facts.length === 1 ? 'memory' : 'memories'} · ${where}`;
  }
}

function setPanelNote(which, text) {
  const el = $(which === 'voice' ? 'voicestate' : 'brainstate');
  if (el) el.textContent = text;
}

function updatePanel() {
  const voiceText = voice.ready
    ? 'Voice: her own Fish Audio model, streamed from her server, speaking Japanese. No key in this page.'
    : 'Her online voice is unavailable right now. Her replies stay on screen; there is no local voice fallback.';
  setPanelNote('voice', voiceNote || voiceText);

  const brainText = cloud.ready
    ? `Online brain: ${cloud.model || 'Groq'} through her server. Every reply comes from there, and nothing is generated on this device.`
    : `Her online brain is unreachable${cloud.reason ? ` (${cloud.reason})` : ''}. She needs a connection to answer.`;
  setPanelNote('brain', brainNote || brainText);

  const count = $('convcount');
  if (count) {
    const where = memory.kind === 'indexeddb' ? 'IndexedDB' : 'localStorage';
    count.textContent = `${memory.turns.length} messages saved on this device · ${memory.facts.length} long-term ${memory.facts.length === 1 ? 'memory' : 'memories'} · ${where}`;
  }

  const cap = $('capstate');
  if (cap) {
    if (avatarInfo) {
      cap.textContent = `Rig: ${avatarInfo.bones} body bones · ${avatarInfo.fingers} finger joints · mouth shapes: ${avatarInfo.visemes.join(' ') || 'none'} · eye look-at: ${avatarInfo.lookAt ? 'yes' : 'no'}`;
    } else {
      cap.textContent = '';
    }
  }
}


/* ── personality ── */

const jealousySelect = $('jealousy');
const personaStateEl = $('personastate');
const jealousyHintEl = $('jealousyhint');

const JEALOUSY_HINTS = {
  normal: 'A rare dry aside, nothing more. She notices, then lets it go.',
  slight: 'One sulky, sarcastic line when another AI or another person comes up.',
  moderate: 'Open sulking for a line or two, with a pointed question.',
  high: 'A properly dramatic, affectionate sulk — then she relents.',
};

/** Mirrors the saved setting into the tab, and says what it actually does. */
function renderPersonality() {
  const level = getJealousy();
  if (jealousySelect) jealousySelect.value = level;
  if (personaStateEl) {
    personaStateEl.textContent = `Rio Futaba · 100% yandere, ${JEALOUSY_LABELS[level].toLowerCase()} jealousy (${jealousyIndex() + 1} of 4).`;
  }
  if (jealousyHintEl) jealousyHintEl.textContent = JEALOUSY_HINTS[level] || '';
}

jealousySelect?.addEventListener('change', () => {
  const level = setJealousy(jealousySelect.value);
  renderPersonality();
  // The face answers the dial at once; her words change on the next reply,
  // because the level travels in the instructions her brain receives.
  if (jealousyIndex() > 0) avatar.applyMood('jealous', 2 + jealousyIndex());
  else avatar.applyMood('calm', 2);
  setStatus(`Jealousy: ${JEALOUSY_LABELS[level]}. Her next reply is written with it.`);
});

/* ── emotional state, status panel, optional debugger ── */

const csEmotionEl = $('cs-emotion');
const csBodyEl = $('cs-body');
const csBrainEl = $('cs-brain');
const csVoiceEl = $('cs-voice');
const csPersonaEl = $('cs-persona');
const debugEl = $('debugger');
const short = (v) => (Number(v) || 0).toFixed(2);
let lastEmotion = emotion.active();
let debugOpen = new URLSearchParams(location.search).has('debug');

function dbgSet(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function syncDebugger() {
  if (!debugEl || debugEl.hidden) return;
  const snap = emotion.snapshot();
  dbgSet('dbg-emotion', `${snap.label}${snap.manual ? ' · manual' : ''} · for ${snap.age}s`);
  dbgSet('dbg-face', `${snap.mood}${snap.recent.length ? ` (recent: ${snap.recent.join(', ')})` : ''}`);
  dbgSet('dbg-state', avatar.state);
  dbgSet('dbg-mouth', `あ ${short(avatar.mouth?.aa)} · お ${short(avatar.mouth?.oh)}`);
  dbgSet('dbg-lipsync', avatar.speaking ? `active · level ${short(avatar.mouthLevel)}` : 'off · mouth at rest');
  dbgSet('dbg-gaze', avatar.eyes?.length ? `eye bones (${avatar.eyes.length}) · look-at override off` : 'no eye bones found');
  dbgSet('dbg-controller', 'emotion.js → avatar.applyMood → face.applyFaceRig');
  dbgSet('dbg-model', avatar.vrm ? 'loaded' : 'loading or failed');
}

function syncPanel() {
  emotion.tick();
  if (emotion.active() !== lastEmotion) {
    lastEmotion = emotion.active();
    avatar.applyMood(emotion.moodKey(), 4);
  }
  if (csEmotionEl) csEmotionEl.textContent = emotion.label();
  if (csBodyEl) csBodyEl.textContent = avatar.state || 'idle';
  if (csBrainEl) {
    csBrainEl.textContent = offlineFlag || navigator.onLine === false
      ? 'offline'
      : state === 'thinking'
        ? 'waiting for reply'
        : cloud.ready
          ? 'online · ready'
          : 'connecting';
  }
  if (csVoiceEl) {
    csVoiceEl.textContent = avatar.speaking ? 'speaking' : state === 'speaking' ? 'preparing' : 'silent';
  }
  if (csPersonaEl) {
    csPersonaEl.textContent = `100% yandere · ${(JEALOUSY_LABELS[getJealousy()] || 'Slight').toLowerCase()} jealousy`;
  }
  syncDebugger();
}

function setDebugger(open) {
  debugOpen = !!open;
  if (debugEl) debugEl.hidden = !debugOpen;
  if (debugOpen) syncDebugger();
}

if (debugOpen) setDebugger(true);
$('dbgclose')?.addEventListener('click', () => setDebugger(false));
document.querySelectorAll('[data-emotion]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.emotion;
    if (key === 'auto') {
      emotion.clearManual();
      avatar.applyMood(emotion.moodKey(), 4);
      setStatus('Animation back to automatic.');
    } else {
      emotion.setManual(key);
      avatar.applyMood(emotion.moodKey(), 3600);
      setStatus(`Previewing ${EMOTION_LABELS[key]}. Press Auto to hand it back.`);
    }
    syncDebugger();
  });
});
addEventListener('keydown', (event) => {
  if (event.shiftKey && (event.key === 'D' || event.key === 'd')) setDebugger(!debugOpen);
});
setInterval(syncPanel, 400);
syncPanel();

function openPanel() {
  updatePanel();
  renderFacts();
  panelEl?.classList.add('open');
  panelEl?.setAttribute('aria-hidden', 'false');
}
function closePanel() {
  panelEl?.classList.remove('open');
  panelEl?.setAttribute('aria-hidden', 'true');
}

settingsBtn?.addEventListener('click', openPanel);
$('panelclose')?.addEventListener('click', closePanel);
panelEl?.addEventListener('click', (event) => {
  if (event.target === panelEl) closePanel();
});

$('memadd')?.addEventListener('click', async () => {
  const text = prompt('Something she should remember about you?');
  if (text && (await memory.addFact(text, 'manual'))) {
    renderFacts();
    setStatus('Saved to her memory.');
  }
});

$('memclear')?.addEventListener('click', async () => {
  if (memory.facts.length && confirm('Forget everything she remembers about you?')) {
    await memory.clearFacts();
    renderFacts();
  }
});

$('convclear')?.addEventListener('click', async () => {
  if (confirm('Clear the saved conversation? Her long-term memories are kept.')) {
    await memory.clearTurns();
    renderHistory();
    updatePanel();
    setStatus('Conversation cleared. Her long-term memories are still there.');
  }
});

$('memexport')?.addEventListener('click', () => {
  try {
    const data = memory.exportData();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `rio-memory-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (err) {
    setStatus('This browser would not create the backup file.');
  }
});

$('voice-retry')?.addEventListener('click', async () => {
  setPanelNote('voice', 'Reaching her voice service…');
  voiceNote = '';
  try {
    await voice.reload();
    setPanelNote('voice', voice.ready ? 'Her online voice is ready.' : 'Her voice service is still not answering.');
  } catch (err) {
    setPanelNote('voice', `Could not reach her voice service: ${String(err.message || err)}`);
  }
  updatePanel();
});

$('voice-demo')?.addEventListener('click', async () => {
  let ok = await unlockVoice(2500);
  if (!ok) {
    // A second attempt inside the same gesture catches contexts that report
    // their old state for a tick after the first resume.
    await delay(150);
    ok = await unlockVoice(2500);
  }
  if (!ok) {
    if (inFrame) {
      offerOwnTab('Her page is inside another page, which mutes it. Open her in her own tab and try again.');
      setPanelNote('voice', 'This page is framed by another page, and browsers mute audio in frames. Open her own tab, then try again.');
    } else {
      setPanelNote('voice', 'Tap anywhere on the page once, then press “Hear a sample” again.');
    }
    return;
  }
  const run = ++runToken;
  bridge?.cancel();
  voice.stop();
  avatar.endSpeech();
  // The sample is Japanese too, with its translation on screen: it is the same
  // voice she will use for every reply.
  const sample = INTROS[0];
  showLine('Rio', sample.en);
  await voice.speak(sample.ja, run);
  if (run === runToken) {
    avatar.endSpeech();
    setState('idle');
  }
});

/* ── go ── */

updatePanel();
renderPersonality();
requestAnimationFrame(frame);
bootSequence().catch((err) => {
  console.error('[boot]', err);
  bootStatus('Rio could not start.');
  if (bootSkipEl) bootSkipEl.hidden = false;
});

if (!Ears.supported) {
  setStatus('This browser has no speech recognition — type to her instead.');
} else if (inFrame) {
  offerOwnTab('Her microphone needs her own tab — open her here and the mic will work.');
}

// Expose a tiny read-only view for debugging in the console.
window.rio = {
  get state() {
    return state;
  },
  get voiceMode() {
    return voice.mode;
  },
  get speechLang() {
    return SPEECH_LANG;
  },
  get subtitle() {
    return textEl ? textEl.textContent : '';
  },
  get intro() {
    return pendingIntro ? pendingIntro.en : null;
  },
  get cloudReady() {
    return cloud.ready;
  },
  get cloudReason() {
    return cloud.reason;
  },
  get memoryStats() {
    return memory.stats;
  },
  get avatarInfo() {
    return avatarInfo;
  },
  get mouth() {
    return avatar.getMouthShape();
  },
  get mouthDebug() {
    return avatar.getMouthDebug();
  },
  get emotion() {
    return { ...avatar.face };
  },
  get face() {
    return avatar.getFaceDebug();
  },
  get facts() {
    return memory.facts.map((f) => f.text);
  },
  get turns() {
    return memory.turns.length;
  },
  get level() {
    return voice.getLevel();
  },
  get gestureCount() {
    return avatar.gestures.length;
  },
  get mood() {
    return avatar.moodName;
  },
  get game() {
    return persona.gameLabel;
  },
  get asides() {
    return persona.asides;
  },
  get persona() {
    return persona;
  },
  get speechPlan() {
    return avatar.plan.length;
  },
  get avatar() {
    return avatar;
  },
  get motion() {
    return avatar.getMotion();
  },
};
