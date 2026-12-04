// Rio's face: mouth shapes from her own words, blinking, gaze and the small
// stack of VRM expressions. It runs alongside the body animation and never
// fights it — nothing here touches a body bone.
//
// At this camera distance the face is the whole performance, so expression is
// treated as a small set of named moods that fade into each other, with the
// words adding a temporary tint on top.

import { clamp, approach } from './gestures.js?v=43';

export const EMOTION_WORDS = {
  happy: /(happy|glad|love|lovely|great|nice|wonderful|good|cute|fun|laugh|haha|yay|beautiful|sweet|proud|excited|awesome|thank|welcome back)/gi,
  sad: /(sorry|sad|unfortunately|miss|lost|hurt|tired|lonely|sigh|hard|difficult|afraid|worried)/gi,
  surprised: /(wow|really|oh|whoa|sudden|surpris|amazing|unexpected|no way)/gi,
  angry: /(angry|annoying|hate|rude|mad|frustrat|ugh)/gi,
  shy: /(shy|embarrass|blush|fluster|careful|compliment|you are too kind|stop it)/gi,
};

/* Neither voice exposes phonemes, and she speaks Japanese, so the mouth shapes
   are estimated from the kana she is about to say. Each kana carries exactly
   one vowel, which is what a viseme needs. */
const KANA_ROWS = {
  aa: 'あかさたなはまやらわがざだばぱぁゃアカサタナハマヤラワガザダバパァャ',
  ih: 'いきしちにひみりぎじぢびぴぃイキシチニヒミリギジヂビピィ',
  ou: 'うくすつぬふむゆるぐずづぶぷぅゅウクスツヌフムユルグズヅブプゥュ',
  ee: 'えけせてねへめれげぜでべぺぇエケセテネヘメレゲゼデベペェ',
  oh: 'おこそとのほもよろをごぞどぼぽぉょオコソトノホモヨロヲゴゾドボポォョ',
};
const KANA_VISEME = new Map();
for (const [vowel, chars] of Object.entries(KANA_ROWS)) {
  for (const ch of chars) KANA_VISEME.set(ch, { v: vowel, w: vowel === 'aa' ? 0.95 : 0.85, dur: 1 });
}

function kanaViseme(ch) {
  const hit = KANA_VISEME.get(ch);
  if (hit) return hit;
  // ん closes the mouth, っ is a silent beat, and ー holds the vowel before it.
  if (ch === 'ん' || ch === 'ン') return { v: null, w: 0.7, dur: 0.65 };
  if (ch === 'っ' || ch === 'ッ') return { v: null, w: 0.85, dur: 0.4 };
  if (ch === 'ー') return { v: null, w: 0.55, dur: 0.55 };
  return null;
}

function visemeFor(ch) {
  switch (ch) {
    case 'a': return { v: 'aa', w: 0.95, dur: 1 };
    case 'e': return { v: 'ee', w: 0.8, dur: 1 };
    case 'i': case 'y': return { v: 'ih', w: 0.78, dur: 0.9 };
    case 'o': return { v: 'ou', w: 0.9, dur: 1 };
    case 'u': return { v: 'ou', w: 0.85, dur: 0.95 };
    case 'w': return { v: 'ou', w: 0.6, dur: 0.8 };
    case 'm': case 'b': case 'p': return { v: null, w: 0.9, dur: 0.7 };
    case 'f': case 'v': return { v: 'ih', w: 0.34, dur: 0.6 };
    case 's': case 'z': case 'c': case 'x': return { v: 'ih', w: 0.3, dur: 0.6 };
    case 'r': case 'n': case 'd': case 't': case 'l': return { v: 'aa', w: 0.3, dur: 0.55 };
    case 'k': case 'g': case 'q': return { v: 'aa', w: 0.3, dur: 0.55 };
    case 'j': case 'h': return { v: 'aa', w: 0.28, dur: 0.55 };
    case ' ': return { v: null, w: 0.7, dur: 0.7 };
    default: return { v: null, w: 0.25, dur: 0.5 };
  }
}

export function buildVisemePlan(text) {
  const plan = [];
  const s = String(text || '').toLowerCase();
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const kana = kanaViseme(ch);
    if (kana) {
      plan.push(kana);
      continue;
    }
    if (/[a-z ]/.test(ch)) {
      plan.push(visemeFor(ch));
      continue;
    }
    // Long vowels after a kana mark a held vowel, not a rest.
    if (ch === 'ー' || ch === '〜') {
      plan.push({ v: null, w: 0.55, dur: 0.55 });
      continue;
    }
    plan.push({ v: null, w: 0.8, dur: /[.!?]/.test(ch) ? 1.6 : 0.9 });
  }
  return plan.length ? plan : [{ v: null, w: 0.5, dur: 1 }];
}

export function readEmotion(text) {
  const s = String(text || '');
  const count = (re) => (s.match(re) || []).length;
  let happy = Math.min(0.5, 0.06 + count(EMOTION_WORDS.happy) * 0.11);
  let sad = Math.min(0.35, count(EMOTION_WORDS.sad) * 0.12);
  let surprised = Math.min(0.4, count(EMOTION_WORDS.surprised) * 0.14);
  const angry = Math.min(0.2, count(EMOTION_WORDS.angry) * 0.09);
  const shy = Math.min(0.4, count(EMOTION_WORDS.shy) * 0.16);
  if (s.includes('!')) happy += 0.05;
  if (s.includes('?')) surprised += 0.04;
  return { happy, sad, surprised, angry, shy };
}

/* The moods her face moves between. Weights are for the VRM expressions;
   the gaze and head hints nudge the eyes and the neck in the same direction,
   which is what actually sells an expression at this distance. */
export const MOODS = {
  calm: {
    happy: 0.12, relaxed: 0.22, surprised: 0.0, sad: 0.0,
    gaze: { x: 0, y: 0 }, tilt: 0.0, turn: 0.0, nod: 0.0,
  },
  smile: {
    happy: 0.32, relaxed: 0.36, surprised: 0.0, sad: 0.0,
    gaze: { x: 0.02, y: 0.0 }, tilt: 0.025, turn: 0.0, nod: -0.004,
  },
  bright: {
    happy: 0.66, relaxed: 0.14, surprised: 0.06, sad: 0.0,
    gaze: { x: 0, y: 0.008 }, tilt: 0.035, turn: 0.0, nod: -0.012,
  },
  curious: {
    happy: 0.26, relaxed: 0.12, surprised: 0.24, sad: 0.0,
    gaze: { x: 0.025, y: -0.006 }, tilt: 0.075, turn: 0.018, nod: -0.006,
  },
  thoughtful: {
    happy: 0.06, relaxed: 0.28, surprised: 0.03, sad: 0.04,
    gaze: { x: -0.05, y: 0.055 }, tilt: 0.05, turn: -0.022, nod: 0.022,
  },
  shy: {
    happy: 0.36, relaxed: 0.44, surprised: 0.07, sad: 0.0,
    gaze: { x: -0.035, y: 0.05 }, tilt: -0.065, turn: -0.03, nod: 0.018,
  },
  surprise: {
    happy: 0.1, relaxed: 0.0, surprised: 0.6, sad: 0.0,
    gaze: { x: 0, y: -0.01 }, tilt: 0.02, turn: 0.0, nod: -0.02,
  },
  // The moods her personality layer asks for. Each one is a different little
  // arrangement of the same five expression weights, plus the head and gaze
  // hints that actually read at this distance.
  smug: {
    happy: 0.34, relaxed: 0.3, surprised: 0.02, sad: 0.0, angry: 0.02,
    gaze: { x: 0.035, y: 0.014 }, tilt: 0.07, turn: 0.026, nod: -0.008,
  },
  amused: {
    happy: 0.68, relaxed: 0.22, surprised: 0.1, sad: 0.0, angry: 0.0,
    gaze: { x: 0, y: 0.005 }, tilt: 0.042, turn: 0.0, nod: -0.014,
  },
  annoyed: {
    happy: 0.05, relaxed: 0.12, surprised: 0.1, sad: 0.04, angry: 0.22,
    gaze: { x: -0.03, y: 0.032 }, tilt: -0.06, turn: -0.022, nod: 0.01,
  },
  excited: {
    happy: 0.8, relaxed: 0.06, surprised: 0.16, sad: 0.0, angry: 0.0,
    gaze: { x: 0, y: -0.01 }, tilt: 0.04, turn: 0.0, nod: -0.016,
  },
  disappointed: {
    happy: 0.02, relaxed: 0.1, surprised: 0.02, sad: 0.34, angry: 0.05,
    gaze: { x: -0.04, y: 0.042 }, tilt: -0.04, turn: -0.03, nod: 0.02,
  },
  competitive: {
    happy: 0.4, relaxed: 0.08, surprised: 0.06, sad: 0.0, angry: 0.08,
    gaze: { x: 0.01, y: -0.012 }, tilt: 0.02, turn: 0.012, nod: -0.012,
  },
  supportive: {
    happy: 0.36, relaxed: 0.42, surprised: 0.02, sad: 0.08, angry: 0.0,
    gaze: { x: 0, y: 0.01 }, tilt: 0.03, turn: 0.0, nod: -0.006,
  },
  confused: {
    happy: 0.05, relaxed: 0.06, surprised: 0.3, sad: 0.02, angry: 0.04,
    gaze: { x: 0.05, y: -0.02 }, tilt: 0.13, turn: 0.032, nod: 0.012,
  },
  playful: {
    happy: 0.58, relaxed: 0.2, surprised: 0.12, sad: 0.0, angry: 0.0,
    gaze: { x: 0.025, y: 0.005 }, tilt: 0.05, turn: 0.02, nod: -0.01,
  },
  serious: {
    happy: 0.04, relaxed: 0.16, surprised: 0.0, sad: 0.1, angry: 0.0,
    gaze: { x: 0, y: 0.02 }, tilt: 0.0, turn: 0.0, nod: 0.006,
  },
  // The yandere-inspired set. The model only has five expression weights, so
  // each mood is a distinct arrangement of those, plus gaze and head hints
  // that do most of the work close up.
  happy: {
    happy: 0.72, relaxed: 0.2, surprised: 0.04, sad: 0.0, angry: 0.0,
    gaze: { x: 0, y: 0.006 }, tilt: 0.03, turn: 0.0, nod: -0.014,
  },
  sad: {
    happy: 0.02, relaxed: 0.08, surprised: 0.0, sad: 0.36, angry: 0.0,
    gaze: { x: -0.03, y: -0.032 }, tilt: -0.02, turn: -0.03, nod: 0.022,
  },
  jealous: {
    happy: 0.1, relaxed: 0.05, surprised: 0.04, sad: 0.12, angry: 0.24,
    gaze: { x: 0.055, y: 0.004 }, tilt: -0.05, turn: 0.055, nod: 0.012,
  },
  affectionate: {
    happy: 0.5, relaxed: 0.52, surprised: 0.0, sad: 0.0, angry: 0.0,
    gaze: { x: 0.004, y: -0.004 }, tilt: 0.055, turn: 0.0, nod: -0.008,
  },
  mischievous: {
    happy: 0.56, relaxed: 0.12, surprised: 0.08, sad: 0.0, angry: 0.04,
    gaze: { x: 0.046, y: 0.006 }, tilt: 0.07, turn: 0.03, nod: -0.01,
  },
  embarrassed: {
    happy: 0.3, relaxed: 0.34, surprised: 0.08, sad: 0.02, angry: 0.0,
    gaze: { x: -0.052, y: -0.036 }, tilt: -0.07, turn: -0.034, nod: 0.02,
  },
  thinking: {
    happy: 0.05, relaxed: 0.24, surprised: 0.02, sad: 0.04, angry: 0.0,
    gaze: { x: -0.05, y: 0.026 }, tilt: 0.04, turn: -0.03, nod: 0.02,
  },
  // The name the mood tags use, so the server can ask for it directly.
  surprised: {
    happy: 0.1, relaxed: 0.0, surprised: 0.6, sad: 0.0, angry: 0.0,
    gaze: { x: 0, y: -0.01 }, tilt: 0.02, turn: 0.0, nod: -0.02,
  },
};

const pick = (list) => list[Math.floor(Math.random() * list.length)];

/* ── the real face rig ──────────────────────────────────────────────────────
   The model is a PMX conversion with 66 facial blend shapes. Only eleven were
   exposed through the VRM expression presets, and those five emotion presets
   are extremely coarse. The shapes below are the ones that actually move her
   brows, eyelids and mouth corners, so each mood can be a distinct shape
   combination instead of a different amount of the same smile.

   Channels are grouped by layer, exactly as they are applied: brows, eyes and
   mouth are independent, and the visemes add to the mouth layer without
   touching the other two. */
export const CHANNEL_MORPHS = {
  browUp: '上',
  browDown: '下',
  browTrouble: '困る',
  browAngry: '怒り',
  browShy: '照れる',
  browSmile: 'にこり',
  browSerious: '真面目',

  eyeSmile: '笑い',
  eyeCalm: '微笑み',
  eyeWide: '驚き',
  eyeSad: '不安',
  eyeAngry: '怒り',
  eyeNarrow: 'ジト目',
  eyeJoy: '笑顔',
  lowLid: null,
  noHighlight: 'HL無し',
  smallPupil: '瞳収縮',
  wink: 'ウィンク',

  mouthSmile: '笑顔',
  mouthSmirk: 'ニコリ',
  mouthCat: null,
  mouthNarrow: 'ん',
  mouthOpen: 'あ',
  mouthWideOpen: 'お',
};

export const MORPH_NAMES = Object.values(CHANNEL_MORPHS);

/* How fast each morph channel travels, in the fraction of the remaining
   distance per second. They are grouped by the layer they belong to so a mood
   change reads as a face moving — brows settling, then lids, then the mouth —
   instead of every shape arriving on the same clock. */
export const FACE_RATE = {
  browUp: 4.6, browDown: 4.8, browTrouble: 4.4, browAngry: 5.0,
  browShy: 4.2, browSmile: 4.8, browSerious: 4.6,
  eyeSmile: 6.2, eyeCalm: 5.8, eyeWide: 7.4, eyeSad: 5.2, eyeAngry: 6.6,
  eyeNarrow: 5.6, eyeJoy: 6.2, lowLid: 5.4, noHighlight: 3.2,
  smallPupil: 4.0, wink: 8.0,
  mouthSmile: 7.2, mouthSmirk: 6.8, mouthCat: 6.4, mouthNarrow: 6.6,
  mouthOpen: 9.0, mouthWideOpen: 9.0,
};

/* The morph-name form of the same rates, so the per-frame smoothing in
   avatar.js does not have to map channel names to shapes every frame. */
export const MORPH_RATE = {};
for (const key in FACE_RATE) {
  const name = CHANNEL_MORPHS[key];
  if (name) MORPH_RATE[name] = Math.max(MORPH_RATE[name] || 0, FACE_RATE[key]);
}

/* One arrangement of those channels per mood. Every value is a morph weight;
   zero can be omitted. These are deliberately stronger than the old stack —
   the previous version scaled every emotion down to under a quarter and then
   capped the one strong smile, which is why her face read as blank. */
export const FACE = {
  calm: { browUp: 0.08, eyeCalm: 0.18, mouthSmile: 0.08 },
  smile: { browUp: 0.3, browSmile: 0.24, eyeSmile: 0.12, eyeCalm: 0.3, mouthSmile: 0.62 },
  bright: { browUp: 0.55, browSmile: 0.28, eyeSmile: 0.12, eyeCalm: 0.24, mouthSmile: 0.82, mouthOpen: 0.06 },
  happy: { browUp: 0.6, browSmile: 0.34, eyeSmile: 0.14, eyeCalm: 0.3, mouthSmile: 0.95, mouthOpen: 0.1 },
  excited: { browUp: 0.85, eyeWide: 0.5, eyeSmile: 0.08, mouthSmile: 0.72, mouthWideOpen: 0.34 },
  curious: { browUp: 0.62, browTrouble: 0.16, eyeWide: 0.28, eyeCalm: 0.12, mouthSmile: 0.1 },
  thoughtful: { browTrouble: 0.38, browDown: 0.12, eyeNarrow: 0.2, eyeCalm: 0.16, mouthNarrow: 0.22 },
  thinking: { browTrouble: 0.45, browDown: 0.16, eyeNarrow: 0.34, eyeCalm: 0.12, mouthNarrow: 0.3 },
  shy: { browTrouble: 0.55, browShy: 0.55, eyeCalm: 0.28, eyeSad: 0.16, mouthSmile: 0.18, mouthNarrow: 0.18 },
  embarrassed: { browShy: 0.72, browTrouble: 0.55, eyeCalm: 0.24, eyeSad: 0.22, lowLid: 0.14, mouthSmile: 0.14, mouthNarrow: 0.24 },
  surprise: { browUp: 0.9, eyeWide: 0.82, smallPupil: 0.22, mouthOpen: 0.55 },
  surprised: { browUp: 0.9, eyeWide: 0.82, smallPupil: 0.22, mouthOpen: 0.55 },
  smug: { browUp: 0.48, browAngry: 0.08, eyeNarrow: 0.46, eyeCalm: 0.16, mouthSmirk: 0.78 },
  amused: { browUp: 0.4, eyeSmile: 0.16, eyeCalm: 0.24, mouthSmile: 0.58, mouthSmirk: 0.3 },
  annoyed: { browDown: 0.58, browAngry: 0.38, eyeNarrow: 0.48, eyeAngry: 0.22, mouthNarrow: 0.58 },
  jealous: { browDown: 0.46, browAngry: 0.32, eyeNarrow: 0.58, eyeAngry: 0.16, noHighlight: 0.6, smallPupil: 0.32, mouthSmile: 0.12, mouthNarrow: 0.3 },
  sad: { browTrouble: 0.72, browDown: 0.2, eyeSad: 0.7, lowLid: 0.38, eyeCalm: 0.1, mouthNarrow: 0.42 },
  disappointed: { browTrouble: 0.52, browDown: 0.22, eyeSad: 0.45, eyeNarrow: 0.26, lowLid: 0.2, mouthNarrow: 0.38 },
  // Affectionate is warm eye contact, not a closed-eye smile: なごみ past about
  // half shuts this rig's eyes completely, and the lower-lid shape then pushes
  // the lid through the cheek. A little なごみ softens the gaze; the brows,
  // mouth corners and the held gaze carry the feeling instead.
  affectionate: { browUp: 0.24, browSmile: 0.46, eyeCalm: 0.16, eyeSmile: 0.12, lowLid: 0.06, mouthSmile: 0.8 },
  playful: { browUp: 0.42, browSmile: 0.36, eyeSmile: 0.14, eyeNarrow: 0.1, wink: 0.38, mouthSmirk: 0.55, mouthSmile: 0.22 },
  teasing: { browUp: 0.52, browSmile: 0.3, eyeNarrow: 0.24, eyeSmile: 0.3, mouthSmirk: 0.68 },
  mischievous: { browUp: 0.56, browSmile: 0.42, eyeSmile: 0.3, eyeNarrow: 0.22, wink: 0.42, mouthSmirk: 0.62, mouthCat: 0.24 },
  competitive: { browDown: 0.26, browAngry: 0.2, eyeNarrow: 0.32, eyeCalm: 0.12, mouthSmirk: 0.46, mouthSmile: 0.2 },
  supportive: { browTrouble: 0.3, browSmile: 0.22, eyeCalm: 0.32, eyeSmile: 0.16, mouthSmile: 0.48 },
  confused: { browUp: 0.36, browTrouble: 0.58, eyeWide: 0.32, mouthNarrow: 0.34, mouthOpen: 0.08 },
  serious: { browSerious: 0.58, browDown: 0.22, eyeNarrow: 0.28, eyeCalm: 0.1, mouthNarrow: 0.32 },
  neutral: { browUp: 0.08, eyeCalm: 0.16, mouthSmile: 0.06 },
};

/** Converts a mood's channel weights into morph-name weights, with the
 *  word-level tint and the idle accents folded in. Conflicting shapes are
 *  damped here rather than allowed to fight on the face. */
export function faceTargets(name, tone = {}, pulses = {}) {
  const base = FACE[name] || FACE.calm;
  const v = { ...base };
  const add = (key, value) => { v[key] = (v[key] || 0) + value; };

  // The emotion in her own words tints the pose she chose.
  if (tone.happy > 0) {
    add('mouthSmile', tone.happy * 0.3);
    add('eyeSmile', tone.happy * 0.14);
    add('browUp', tone.happy * 0.12);
  }
  if (tone.sad > 0) {
    add('eyeSad', tone.sad * 0.45);
    add('browTrouble', tone.sad * 0.4);
    add('lowLid', tone.sad * 0.2);
  }
  if (tone.surprised > 0) {
    add('browUp', tone.surprised * 0.35);
    add('eyeWide', tone.surprised * 0.35);
    add('mouthOpen', tone.surprised * 0.18);
  }
  if (tone.angry > 0) {
    add('browDown', tone.angry * 0.4);
    add('eyeNarrow', tone.angry * 0.25);
  }
  if (tone.shy > 0) {
    add('browShy', tone.shy * 0.4);
    add('eyeCalm', tone.shy * 0.15);
    add('lowLid', tone.shy * 0.14);
  }

  // Small idle life, never enough to change the mood.
  add('browUp', (pulses.brow || 0) * 0.1);
  add('mouthSmile', (pulses.smile || 0) * 0.08);

  // A wide eye cannot also be a narrowed or smiling one.
  if (v.eyeWide > 0.3) {
    v.eyeNarrow = (v.eyeNarrow || 0) * 0.3;
    v.eyeSmile = (v.eyeSmile || 0) * 0.55;
  }
  if (v.eyeSad > 0.3) v.eyeSmile = (v.eyeSmile || 0) * 0.35;
  if (v.eyeNarrow > 0.3) v.eyeSmile = (v.eyeSmile || 0) * 0.6;
  // A wide-open mouth cannot also be a broad smile, but a slightly parted one
  // (a cheerful smile) should keep its corners.
  if (v.mouthOpen > 0.25) v.mouthSmile = (v.mouthSmile || 0) * 0.7;
  if (v.mouthWideOpen > 0.15) v.mouthSmile = (v.mouthSmile || 0) * 0.7;
  if (v.mouthSmirk > 0.3) v.mouthSmile = (v.mouthSmile || 0) * 0.65;

  // This model's 笑い shape closes the eyes into arcs above about a third, so
  // it stays an accent; the mouth corners and the gaze carry the smile.
  v.eyeSmile = Math.min(v.eyeSmile || 0, 0.14);

  // Eyelid budget. なごみ (eyeCalm), 笑い (eyeSmile) and 下眼上 (lowLid) all pull
  // the lids down, and they stack: on this rig なごみ near half already shuts
  // the eyes, at which point 下眼上 drives the lower lid into the cheek. Bound
  // the combined closure so every expression keeps a visible, open eye shape.
  // Blinks are a separate layer and are deliberately not counted here.
  v.eyeCalm = Math.min(v.eyeCalm || 0, 0.4);
  const LID_BUDGET = 0.5;
  const closure = (v.eyeCalm || 0) * 0.9 + (v.eyeSmile || 0) * 0.9 + (v.lowLid || 0) * 0.55;
  if (closure > LID_BUDGET) {
    const k = LID_BUDGET / closure;
    v.eyeCalm = (v.eyeCalm || 0) * k;
    v.eyeSmile = (v.eyeSmile || 0) * k;
    v.lowLid = (v.lowLid || 0) * k;
  }

  const out = {};
  for (const key in CHANNEL_MORPHS) {
    const value = v[key];
    if (value && CHANNEL_MORPHS[key]) out[CHANNEL_MORPHS[key]] = clamp(value, 0, 1);
  }
  return out;
}

/* Picks what her face is doing. A mood asked for by the personality layer owns
   the face for its whole hold; the slow idle rotation only runs when nothing
   else has claimed it, and it never interrupts her while she is speaking. */
export function advanceMood(av, d) {
  const tone = av.tone || (av.tone = { happy: 0, sad: 0, surprised: 0, angry: 0, shy: 0 });
  for (const key in tone) tone[key] = approach(tone[key], 0, 0.16, d);

  av.moodHold = Math.max(0, (av.moodHold || 0) - d);
  av.moodWait = (av.moodWait ?? 3) - d;
  if (av.moodHold <= 0 && !av.speaking && av.moodWait <= 0) {
    av.moodWait = 7 + Math.random() * 7;
    let pool = ['calm', 'calm', 'smile', 'thoughtful'];
    switch (av.state) {
      case 'thinking': pool = ['thinking', 'thoughtful', 'calm']; break;
      case 'listening': pool = ['curious', 'curious', 'calm', 'smile']; break;
      case 'greeting': pool = ['smile', 'happy']; break;
      case 'excited': pool = ['excited', 'happy']; break;
      case 'confused': pool = ['confused', 'curious']; break;
      case 'error': pool = ['sad', 'calm']; break;
      default: break;
    }
    let next = pick(pool);
    // A strong feeling in the words overrides the neutral rotation, but only
    // with the mood those words actually carry.
    if (tone.surprised > 0.28) next = 'surprised';
    else if (tone.shy > 0.2) next = 'embarrassed';
    else if (tone.sad > 0.18) next = 'sad';
    else if (tone.angry > 0.14) next = 'annoyed';
    else if (tone.happy > 0.32) next = 'happy';
    if (next === av.moodName) next = pick(pool.filter((m) => m !== av.moodName)) || next;
    av.moodName = FACE[next] ? next : 'calm';
  }
  const mood = MOODS[av.moodName] || MOODS.calm;

  // Two small, irregular accents so a resting face is never frozen.
  av.browWait = (av.browWait ?? 5) - d;
  if (av.browWait <= 0) {
    av.browWait = 6 + Math.random() * 7;
    av.browPulse = 1;
  }
  av.browPulse = Math.max(0, (av.browPulse || 0) - d * 2.1);
  av.smileWait = (av.smileWait ?? 7) - d;
  if (av.smileWait <= 0) {
    av.smileWait = 8 + Math.random() * 8;
    av.smilePulse = 1;
  }
  av.smilePulse = Math.max(0, (av.smilePulse || 0) - d * 1.25);

  av.faceTarget = faceTargets(av.moodName, tone, { brow: av.browPulse, smile: av.smilePulse });

  // Head and gaze hints travel with the mood, smoothed separately.
  const rate = Math.min(1, d * 1.1);
  av.moodGaze = av.moodGaze || { x: 0, y: 0 };
  av.moodGaze.x += (mood.gaze.x + tone.shy * -0.02 - av.moodGaze.x) * rate;
  av.moodGaze.y += (mood.gaze.y + tone.shy * 0.03 - av.moodGaze.y) * rate;
  av.moodTilt = (av.moodTilt || 0) + (mood.tilt - (av.moodTilt || 0)) * rate;
  av.moodTurn = (av.moodTurn || 0) + (mood.turn - (av.moodTurn || 0)) * rate;
  av.moodNod = (av.moodNod || 0) + (mood.nod - (av.moodNod || 0)) * rate;
}

/* Writes the three face layers onto the merged mesh. Brows, eyes and mouth are
   set independently; the visemes only ever add to the mouth, so speaking can
   never reset a smile, a scowl or a pair of lowered brows. Real blinks and the
   mood's narrowed lids share the blink shape, so the wider one wins. */
export function applyFaceRig(mesh, face, mouth, eyeBlink, squint = 0) {
  const dict = mesh?.morphTargetDictionary;
  const influences = mesh?.morphTargetInfluences;
  if (!dict || !influences) return;

  const set = (name, value) => {
    const index = dict[name];
    if (index !== undefined) influences[index] = clamp(value, 0, 1);
  };

  for (const name of MORPH_NAMES) set(name, face[name] || 0);

  /* Mouth budget. The smile and the spoken vowels both stretch the same lips,
     and on this model stacking them at full weight opens the mouth past what
     the interior shell can cover. While a vowel has the mouth open, the smile's
     lip stretch gives up a third of its weight, so a grin stays a grin instead
     of becoming a yawn. */
  const open = Math.max(mouth.aa || 0, mouth.ih || 0, mouth.ou || 0, mouth.ee || 0, mouth.oh || 0);
  if (open > 0) set(CHANNEL_MORPHS.mouthSmile, (face[CHANNEL_MORPHS.mouthSmile] || 0) * (1 - 0.3 * open));

  // The mood's partial squint is an accent, and it shares the blink morph with
  // the lids the expression already draws down (なごみ, 笑い, 下眼上). Give it
  // only the room that is left, so a warm expression keeps a visible eye while
  // a real blink still closes completely.
  const lidLoad =
    (face[CHANNEL_MORPHS.eyeCalm] || 0) +
    (face[CHANNEL_MORPHS.eyeSmile] || 0) +
    (face[CHANNEL_MORPHS.lowLid] || 0);
  const lidRoom = clamp(1 - lidLoad, 0.25, 1);
  set('まばたき', Math.max(eyeBlink || 0, (squint || 0) * lidRoom));

  // Lip-sync layer: open-mouth shapes only, and never below the expression's
  // own mouth pose (a surprised open mouth stays open while she talks). The
  // soft knee keeps a loud syllable from driving a shape to full weight, which
  // is where the lips start to deform the cheek around them.
  const soft = (v) => (v <= 0.6 ? v : 0.6 + (v - 0.6) * 0.45);
  set('あ', Math.max(face['あ'] || 0, soft(mouth.aa || 0)));
  set('い', Math.max(face['い'] || 0, soft(mouth.ih || 0)));
  set('う', Math.max(face['う'] || 0, soft(mouth.ou || 0)));
  set('え', Math.max(face['え'] || 0, soft(mouth.ee || 0)));
  set('お', Math.max(face['お'] || 0, soft(mouth.oh || 0)));
}
