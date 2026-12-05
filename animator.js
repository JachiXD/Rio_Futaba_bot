// Yae's animation controller.
//
// One place decides which performance has the floor each frame: blinking, eye
// movement, lip-sync and head attention. Body gestures stay in motion.js and
// expression weights stay in face.js; this module produces the smoothed values
// both of them consume.
//
// The priority order is explicit: speaking outranks listening, listening
// outranks idle, and blinking and gaze keep running underneath all of them, so
// a gesture can never switch her eyes off.

import { clamp, approach } from './gestures.js?v=36';

const RANK = {
  idle: 0,
  error: 1,
  listening: 2,
  thinking: 2,
  confused: 3,
  greeting: 3,
  excited: 3,
  speaking: 4,
};

// Where her eyes rest, in metres on the camera plane. Positive x is to the
// viewer's right, positive y is up. The whole set is scaled by camera distance
// so a glance reads the same in every framing.
const LOOK = {
  user: { x: 0, y: 0 },
  thinking: { x: -0.055, y: 0.028 },
  thoughtful: { x: -0.05, y: 0.026 },
  shy: { x: -0.045, y: -0.03 },
  embarrassed: { x: -0.052, y: -0.036 },
  jealous: { x: 0.055, y: 0.004 },
  annoyed: { x: 0.05, y: 0.002 },
  smug: { x: 0.032, y: 0.008 },
  mischievous: { x: 0.046, y: 0.006 },
  playful: { x: 0.028, y: 0.004 },
  affectionate: { x: 0.004, y: -0.004 },
  sad: { x: -0.03, y: -0.032 },
  disappointed: { x: -0.028, y: -0.03 },
  surprise: { x: 0, y: 0.004 },
  surprised: { x: 0, y: 0.004 },
  confused: { x: 0.03, y: 0.01 },
};

// Partial eyelid closure, layered on top of real blinks. This is how narrowed
// eyes read without a dedicated expression on the model.
const SQUINT = {
  smug: 0.32,
  amused: 0.22,
  annoyed: 0.4,
  jealous: 0.38,
  mischievous: 0.26,
  shy: 0.16,
  embarrassed: 0.2,
  playful: 0.16,
  disappointed: 0.2,
};

export class Animator {
  constructor(av) {
    this.av = av;
    this.rank = 0;

    // Gaze
    this.gaze = { x: 0, y: 0 };
    this.gazeGoal = { x: 0, y: 0 };
    this.lookTimer = 0.6 + Math.random() * 1.2;

    // Blink
    this.blinkWait = 1.6 + Math.random() * 2.8;
    this.blinkPhase = -1;
    this.blinkT = 0;
    this.blinkDouble = false;
    this.blinkSlow = false;
    this.blink = 0;
    this.squint = 0;

    // Mouth. This is the same object the expression layer writes to, so there
    // is one source of truth for her visemes.
    this.mouth = av.mouth;
    this.level = 0;
    this.open = 0;
    this.peak = 0.16;
    this.planPos = 0;
    this.planDuration = 1;
    this.silence = 1;

    // Head attention
    this.head = { nod: 0, turn: 0, tilt: 0 };
    this.headGoal = { nod: 0, turn: 0, tilt: 0 };
    this.listenWait = 2.5 + Math.random() * 3;
    this.listenPulse = 0;
  }

  setState(next) {
    this.rank = RANK[next] ?? 0;
    // Thinking looks away on purpose; listening comes straight back to the
    // person. Both happen at the next glance decision.
    if (next === 'thinking') {
      this.lookTimer = Math.min(this.lookTimer, 0.35);
    } else if (next === 'listening') {
      this.lookTimer = Math.min(this.lookTimer, 0.6);
    }
  }

  /** A new spoken clause: the viseme clock restarts on the clip's own length. */
  beginClause(text, duration) {
    this.planPos = 0;
    this.planDuration = Math.max(0.35, duration || 1);
  }

  /**
   * Where we are inside the current clip, in seconds, taken from the audio
   * context when it is available. Counting frame deltas looked fine in a
   * foreground tab, but a throttled or stalled frame made the mouth drift
   * away from the voice; the audio playhead cannot drift.
   */
  #clauseTime(dt) {
    const clock = this.av.clauseClock?.();
    const duration = Math.max(0.3, this.planDuration || 1);
    if (clock && Number.isFinite(clock.elapsed) && clock.elapsed >= 0 && clock.elapsed <= duration + 0.35) {
      return clock.elapsed;
    }
    return this.planPos + dt;
  }

  forceBlink() {
    this.blinkPhase = 0;
    this.blinkT = 0;
    this.blinkDouble = false;
    this.blinkSlow = false;
  }

  update(dt, level) {
    this.#updateGaze(dt);
    this.#updateBlink(dt);
    this.#updateMouth(dt, level);
    this.#updateHead(dt);
  }

  /* ── eyes ─────────────────────────────────────────────────────────────── */

  #updateGaze(dt) {
    const av = this.av;
    const mood = av.moodName || 'calm';
    const scale = clamp((av.frame?.distance || 1.1) / 0.9, 0.7, 1.8);

    // Speaking and listening both mean eye contact; thinking and strong
    // feelings pull her gaze away on purpose.
    let base = LOOK.user;
    if (av.state === 'thinking') base = LOOK.thinking;
    else if (av.state === 'listening' || av.state === 'speaking') base = LOOK.user;
    else if (LOOK[mood]) base = LOOK[mood];

    this.lookTimer -= dt;
    if (this.lookTimer <= 0) {
      const attentive = av.state === 'thinking' || av.state === 'listening' || av.state === 'speaking';
      this.lookTimer = attentive ? 0.9 + Math.random() * 1.8 : 1.4 + Math.random() * 2.8;

      // A mood with a direction already (shy looks down-left, jealous looks
      // sideways) must not be cancelled by a random glance in the opposite
      // direction. Those moods keep their line and only twitch around it.
      const directed = ['shy', 'embarrassed', 'jealous', 'annoyed', 'smug', 'mischievous', 'sad', 'disappointed', 'thinking', 'thoughtful'].includes(mood);
      // A real glance away, not just a twitch. She does it far more while she
      // is thinking than while she is listening.
      const glanceChance = directed ? 0.06 : av.state === 'thinking' ? 0.55 : av.state === 'listening' ? 0.1 : 0.2;
      if (Math.random() < glanceChance) {
        const away = this.#pickAway(base);
        this.gazeGoal.x = (base.x + away.x) * scale;
        this.gazeGoal.y = (base.y + away.y) * scale;
        this.lookTimer = av.state === 'thinking' ? 1.1 + Math.random() * 1.7 : 0.7 + Math.random() * 1.1;
      } else {
        // Micro-saccades: her eyes are never perfectly still.
        this.gazeGoal.x = (base.x + (Math.random() - 0.5) * 0.016) * scale;
        this.gazeGoal.y = (base.y + (Math.random() - 0.5) * 0.011) * scale;
      }
    }

    const rate = av.state === 'thinking' ? 3.2 : 6.5;
    this.gaze.x = approach(this.gaze.x, this.gazeGoal.x, rate, dt);
    this.gaze.y = approach(this.gaze.y, this.gazeGoal.y, rate, dt);
  }

  #pickAway(base = { x: 0, y: 0 }) {
    const picks = [
      { x: -0.05, y: 0.02 },
      { x: 0.055, y: 0.012 },
      { x: -0.04, y: -0.018 },
      { x: 0.03, y: -0.024 },
    ];
    const side = Math.sign(base.x);
    const pool = side ? picks.filter((p) => Math.sign(p.x) === side) : picks;
    return pool[Math.floor(Math.random() * pool.length)] || picks[0];
  }

  /* ── blinking ─────────────────────────────────────────────────────────── */

  #updateBlink(dt) {
    const av = this.av;
    this.blinkWait -= dt;
    const speaking = av.state === 'speaking';

    if (this.blinkWait <= 0 && this.blinkPhase < 0) {
      this.blinkPhase = 0;
      this.blinkT = 0;
      const roll = Math.random();
      this.blinkDouble = roll < 0.15;
      this.blinkSlow = roll > 0.9;
      this.blinkWait = speaking ? 1.5 + Math.random() * 2.6 : 2.3 + Math.random() * 4.4;
      // Staring into the middle distance means longer gaps between blinks.
      if (av.state === 'thinking') this.blinkWait += 1.1;
    }

    let value = 0;
    if (this.blinkPhase >= 0) {
      this.blinkT += dt;
      const slow = this.blinkSlow ? 1.6 : 1;
      const close = 0.1 * slow;
      const hold = 0.045 * slow;
      const open = 0.12 * slow;
      if (this.blinkT < 0) {
        value = 0;
      } else if (this.blinkT < close) {
        value = this.blinkT / close;
      } else if (this.blinkT < close + hold) {
        value = 1;
      } else if (this.blinkT < close + hold + open) {
        value = 1 - (this.blinkT - close - hold) / open;
      } else if (this.blinkDouble) {
        // A quick second blink, with a real open gap between them.
        this.blinkDouble = false;
        this.blinkT = -0.11;
      } else {
        this.blinkPhase = -1;
        this.blinkSlow = false;
      }
    }
    this.blink = clamp(value, 0, 1);

    // Narrowed eyes are a mood, not a blink: they ride at a steady partial
    // closure and real blinks still pass through them.
    let target = SQUINT[av.moodName] || 0;
    if (av.emotion?.angry) target = Math.max(target, av.emotion.angry * 0.45);
    if (av.state === 'thinking') target = Math.max(target, 0.12);
    this.squint = approach(this.squint, clamp(target, 0, 0.6), 2.2, dt);
  }

  /* ── mouth ────────────────────────────────────────────────────────────── */

  #updateMouth(dt, level) {
    const av = this.av;
    const raw = clamp(Number(level) || 0, 0, 1);
    const speaking = !!av.speaking;

    // Her clips are not all mixed at the same loudness, so the envelope is
    // measured against its own recent peak instead of a fixed threshold.
    this.peak = Math.max(raw, this.peak - dt * 0.22);
    const norm = clamp(raw / Math.max(0.1, this.peak * 0.9), 0, 1);
    // Below the gate there is no sound, so there must be no mouth movement.
    const voiced = speaking && raw > 0.012;

    this.level = approach(this.level, voiced ? norm : 0, voiced ? 24 : 12, dt);
    this.open = approach(this.open, voiced ? norm : 0, voiced ? 26 : 15, dt);
    if (voiced) this.silence = 0;
    else this.silence += dt;

    if (speaking) this.planPos = this.#clauseTime(dt);

    const targets = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
    const plan = av.plan || [];
    if (voiced && plan.length) {
      const duration = Math.max(0.3, this.planDuration || 1);
      const total = plan.reduce((sum, p) => sum + p.dur, 0) || 1;
      const u = clamp(this.planPos / duration, 0, 1);
      let pos = u * total;
      let i = 0;
      while (i < plan.length - 1 && pos > plan[i].dur) {
        pos -= plan[i].dur;
        i += 1;
      }
      const current = plan[i];
      const next = plan[Math.min(plan.length - 1, i + 1)];
      const blend = clamp(pos / (current.dur || 1), 0, 1);
      const amp = this.open * (0.4 + current.w * 0.6);

      if (current.v) targets[current.v] += amp * 0.9;
      if (blend > 0.4 && next.v) targets[next.v] += amp * 0.35 * blend;
      // The jaw opens a little on every voiced sound, which keeps a run of
      // consonants from looking stamped.
      targets.aa += amp * 0.14;
    }

    // Fast to shape, a little slower to relax: speech closes cleanly, it does
    // not slam shut.
    const rate = this.open > 0.03 ? 24 : 14;
    for (const key in targets) {
      this.mouth[key] = approach(this.mouth[key], clamp(targets[key], 0, 1), rate, dt);
    }
  }

  /* ── head ─────────────────────────────────────────────────────────────── */

  #updateHead(dt) {
    const av = this.av;
    const t = av.time;
    let nod = Math.sin(t * 0.37) * 0.007;
    let turn = Math.sin(t * 0.23 + 1.3) * 0.008;
    let tilt = Math.sin(t * 0.29 + 0.7) * 0.005;

    // The eyes lead and the head follows a little. Looking up has to tip the
    // head back, so the vertical lead is negative. avatar.js subtracts the
    // head's share from the eye angle so the two never double up.
    nod -= this.gaze.y * 1.4;
    turn += this.gaze.x * 1.2;

    if (av.speaking) {
      nod += Math.sin(t * 1.6) * 0.01 + this.open * 0.022;
      turn += Math.sin(t * 0.71) * 0.012;
      tilt += Math.sin(t * 0.63) * 0.009;
    }

    if (av.state === 'listening') {
      this.listenWait -= dt;
      if (this.listenWait <= 0) {
        this.listenPulse = 1;
        this.listenWait = 3 + Math.random() * 4;
      }
      this.listenPulse = Math.max(0, this.listenPulse - dt * 1.5);
      nod += Math.sin(this.listenPulse * Math.PI) * 0.035;
      tilt += 0.03;
    }
    if (av.state === 'thinking') {
      tilt -= 0.055;
      turn -= 0.045;
      nod += 0.016;
    }
    if (av.state === 'confused') {
      tilt += 0.09;
      turn += 0.02;
    }
    if (av.state === 'excited') nod -= 0.02;
    if (av.state === 'error') nod += 0.05;

    this.headGoal.nod = nod;
    this.headGoal.turn = turn;
    this.headGoal.tilt = tilt;
    for (const key of ['nod', 'turn', 'tilt']) {
      this.head[key] = approach(this.head[key], this.headGoal[key], 4.5, dt);
    }
  }

  /** Debug view, used by window.riko.motion while tuning the performance. */
  stats() {
    return {
      state: this.av.state,
      gaze: { x: +this.gaze.x.toFixed(4), y: +this.gaze.y.toFixed(4) },
      blink: +this.blink.toFixed(3),
      squint: +this.squint.toFixed(3),
      mouthOpen: +this.open.toFixed(3),
      mouth: { ...this.mouth },
      head: { nod: +this.head.nod.toFixed(3), turn: +this.head.turn.toFixed(3), tilt: +this.head.tilt.toFixed(3) },
    };
  }
}
