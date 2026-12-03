/**
 * Rio's emotional state, in one place.
 *
 * Everything that shows an emotion — her face, her head, the status panel and
 * the expression debugger — reads this object, so there is exactly one answer
 * to "how is she feeling right now". The controller never invents a state at
 * random: a state is chosen from evidence in the text she is answering, the
 * mood her own brain labelled the sentence with, and how jealous she has been
 * set to be. It then holds that state for its own dwell time before it lets her
 * drift back to neutral.
 *
 * The state names here are the character's states. The face keeps its own mood
 * names (face.js MOODS); FACE_MOOD is the only bridge between the two.
 */

export const EMOTIONS = [
  'neutral',
  'happy',
  'affectionate',
  'jealous',
  'annoyed',
  'embarrassed',
  'surprised',
  'curious',
  'thinking',
  'sad',
  'excited',
];

export const EMOTION_LABELS = {
  neutral: 'Neutral',
  happy: 'Happy',
  affectionate: 'Affectionate',
  jealous: 'Jealous',
  annoyed: 'Annoyed',
  embarrassed: 'Embarrassed',
  surprised: 'Surprised',
  curious: 'Curious',
  thinking: 'Thinking',
  sad: 'Sad',
  excited: 'Excited',
};

/** Character state -> the mood name face.js and avatar.js already understand. */
export const FACE_MOOD = {
  neutral: 'calm',
  happy: 'happy',
  affectionate: 'affectionate',
  jealous: 'jealous',
  annoyed: 'annoyed',
  embarrassed: 'embarrassed',
  surprised: 'surprised',
  curious: 'curious',
  thinking: 'thinking',
  sad: 'sad',
  excited: 'excited',
};

/** How long a state is allowed to last before she settles back to neutral. */
const HOLD_MS = {
  neutral: 0,
  happy: 6000,
  affectionate: 8000,
  jealous: 7000,
  annoyed: 5000,
  embarrassed: 5000,
  surprised: 3500,
  curious: 6000,
  thinking: 5000,
  sad: 7000,
  excited: 5000,
};

/** A state that has just been shown is not shown again this soon. */
const REPEAT_GUARD_MS = 14000;
/** No state can be replaced faster than this, so her face cannot flicker. */
const MIN_DWELL_MS = 2200;
/** A weaker cue cannot push her out of a state she is already in. */
const SWAP_MARGIN = 0.9;

const CUES = {
  happy: [
    /\b(happy|glad|nice|great|thanks|thank you|good|fun|haha|lol|smile)\b/gi,
    /\b(i like|that's good|well done)\b/gi,
  ],
  affectionate: [
    /\b(love|adore|miss you|missed you|cute|sweet|darling|honey|stay with me|mine|hold me|kiss)\b/gi,
    /\b(my |only you|together)\b/gi,
  ],
  jealous: [
    /\b(another (girl|ai|person|woman)|someone else|your ex|who was that|who is she|talking to her|other girls?)\b/gi,
    /\b(jealous|yae|riko)\b/gi,
  ],
  annoyed: [
    /\b(annoying|stupid|idiot|shut up|whatever|seriously|again|stop it|tch|bother)\b/gi,
    /\b(why would you|don't ignore)\b/gi,
  ],
  embarrassed: [
    /\b(embarrass|blush|shy|sorry|i didn't mean|don't look|that's not)\b/gi,
    /\b(heh|uh|um)\b/gi,
  ],
  surprised: [
    /\b(wow|no way|really|surprised|unexpected|what\?|how\?)\b/gi,
    /!{2,}/g,
  ],
  curious: [
    /\b(why|how|what if|curious|interesting|tell me|explain|wonder)\b/gi,
    /\?/g,
  ],
  thinking: [
    /\b(hmm+|maybe|let me think|i think|perhaps|probably|consider)\b/gi,
    /\.\.\.$/g,
  ],
  sad: [
    /\b(sad|lonely|cry|tired|upset|hurt|leave me|gone|miss)\b/gi,
    /\b(i'm sorry)\b/gi,
  ],
  excited: [
    /\b(can't wait|amazing|awesome|let's go|yes+|finally|so good)\b/gi,
    /!/g,
  ],
};

/** The names her own brain labels a sentence with, mapped onto the states above. */
const MOOD_ALIAS = {
  calm: 'neutral',
  relaxed: 'neutral',
  smile: 'happy',
  bright: 'happy',
  playful: 'amused' in FACE_MOOD ? 'happy' : 'happy',
  amused: 'happy',
  smug: 'happy',
  happy: 'happy',
  excited: 'excited',
  affectionate: 'affectionate',
  supportive: 'affectionate',
  shy: 'embarrassed',
  embarrassed: 'embarrassed',
  surprise: 'surprised',
  surprised: 'surprised',
  curious: 'curious',
  confused: 'curious',
  thoughtful: 'thinking',
  thinking: 'thinking',
  serious: 'thinking',
  competitive: 'excited',
  annoyed: 'annoyed',
  disappointed: 'sad',
  sad: 'sad',
  jealous: 'jealous',
  mischievous: 'happy',
};

function scoreText(text) {
  const scores = {};
  const s = String(text || '').toLowerCase();
  if (!s) return scores;
  for (const [emotion, patterns] of Object.entries(CUES)) {
    let hits = 0;
    for (const re of patterns) {
      re.lastIndex = 0;
      const found = s.match(re);
      if (found) hits += found.length;
    }
    if (hits) scores[emotion] = (scores[emotion] || 0) + Math.min(3, hits) * 0.55;
  }
  return scores;
}

export class Emotion {
  constructor({ now = () => performance.now() } = {}) {
    this.now = now;
    this.current = 'neutral';
    this.enteredAt = now();
    // The very first real feeling must not be blocked by the anti-flicker
    // dwell, which only makes sense once she has actually changed state.
    this.settled = false;
    this.manual = null;
    this.recent = [];
    this.lastEvidence = '';
  }

  /** Seconds since the current state was entered. */
  get age() {
    return (this.now() - this.enteredAt) / 1000;
  }

  get isManual() {
    return this.manual !== null;
  }

  label() {
    return EMOTION_LABELS[this.active()] || 'Neutral';
  }

  /** The state that should be on screen, including a debugger override. */
  active() {
    return this.manual || this.current;
  }

  moodKey() {
    return FACE_MOOD[this.active()] || 'calm';
  }

  /** Moves her into a state, unless it is the same one or she is still settling. */
  #enter(next) {
    if (next === this.current) {
      this.enteredAt = this.now();
      return false;
    }
    const dwell = this.now() - this.enteredAt;
    if (this.settled && dwell < MIN_DWELL_MS) return false;
    const seenAt = this.recent.find((r) => r.emotion === next);
    if (seenAt && this.now() - seenAt.at < REPEAT_GUARD_MS) return false;

    this.current = next;
    this.enteredAt = this.now();
    this.settled = true;
    this.recent.unshift({ emotion: next, at: this.now() });
    this.recent = this.recent.slice(0, 4);
    return true;
  }

  /**
   * Reads a finished or partial line of her own reply (or the user's message)
   * and decides whether it changes how she feels. Returns the state name.
   */
  consider(text, { mood = '', jealousy = 'slight', decisive = false, fromUser = false } = {}) {
    if (this.manual) return this.manual;
    const clean = String(text || '').trim();
    if (!clean) return this.current;

    const scores = scoreText(clean);
    const bias = { slight: 0, moderate: 1, high: 2 }[jealousy] ?? 0;
    // Her yandere streak shows up in the arithmetic, not in a special case:
    // the more of it she is set to, the more attention jealousy and affection get.
    if (bias) {
      scores.jealous = (scores.jealous || 0) + bias * 0.7;
      scores.affectionate = (scores.affectionate || 0) + bias * 0.35;
    }
    const alias = MOOD_ALIAS[String(mood || '').toLowerCase()];
    if (alias) scores[alias] = (scores[alias] || 0) + (fromUser ? 1.1 : 1.35);

    const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    const [best, bestScore] = ranked[0] || ['neutral', 0];

    // A user message is weaker evidence about how she feels than her own words.
    const threshold = fromUser ? 1.25 : 0.85;
    if (!best || bestScore < threshold) {
      if (decisive && this.age * 1000 > 1200) this.#enter('neutral');
      return this.current;
    }

    if (best === this.current) {
      // Same feeling reinforced: keep it alive without resetting the guard.
      this.enteredAt = this.now();
      return this.current;
    }

    const currentScore = scores[this.current] || 0;
    if (currentScore && bestScore < currentScore + SWAP_MARGIN && this.current !== 'neutral') {
      return this.current;
    }

    this.#enter(best);
    this.lastEvidence = clean.slice(0, 80);
    return this.current;
  }

  /** Her face has to settle even when the conversation stops moving. */
  tick() {
    if (this.manual) return this.manual;
    const hold = HOLD_MS[this.current] ?? 0;
    if (hold && this.now() - this.enteredAt > hold) {
      this.current = 'neutral';
      this.enteredAt = this.now();
    }
    return this.current;
  }

  /** Debugger only: preview a state without touching the saved personality. */
  setManual(state) {
    if (!EMOTIONS.includes(state)) return this.active();
    this.manual = state;
    return state;
  }

  /** Back to automatic. */
  clearManual() {
    this.manual = null;
    return this.current;
  }

  snapshot() {
    return {
      state: this.active(),
      label: EMOTION_LABELS[this.active()] || 'Neutral',
      mood: this.moodKey(),
      automatic: this.current,
      manual: this.manual,
      age: +this.age.toFixed(2),
      recent: this.recent.map((r) => r.emotion),
    };
  }
}
