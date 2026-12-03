// The context her online brain receives.
//
// There is no local model and no offline reply engine. Her words come from Groq
// through her own server, and so do her memories; if the server cannot be
// reached the page says so instead of inventing an answer.
//
// The server owns her personality prompt. This file only supplies what she
// knows: saved memories, a standing summary and the recent conversation.

export const SYSTEM_PROMPT = [
  'The notes below are the only memories you have. They were saved from earlier conversations with this person.',
  'Use them naturally when they are relevant, and never claim to remember anything that is not listed here.',
  'If a note is stale or they correct it, say so plainly and move on.',
].join(' ');

/** A stored turn as a chat message. Assistant text keeps its paired format. */
function toMessage(turn) {
  if (!turn || !turn.text) return null;
  return {
    role: turn.role === 'riko' ? 'assistant' : 'user',
    content: String(turn.text).slice(0, 4000),
  };
}

/**
 * Builds the message list for one reply: a single system message carrying the
 * memories, the summary, her current persona note and the clock, then the
 * recent turns, then the message being answered.
 */
export function buildMessages({
  facts = [],
  summary = '',
  turns = [],
  userText = '',
  note = '',
  now = new Date(),
  maxTurns = 14,
} = {}) {
  const parts = [SYSTEM_PROMPT];

  parts.push(
    facts.length
      ? `Things you remember about them:\n${facts.map((f) => `- ${f}`).join('\n')}`
      : 'You do not have any saved memories about them yet.',
  );

  if (summary) parts.push(`Standing summary of them and what you have been talking about:\n${summary}`);

  if (note) parts.push(note);

  parts.push(
    `It is ${now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })} at ${now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} where they are.`,
  );

  const messages = [{ role: 'system', content: parts.filter(Boolean).join('\n\n') }];

  const recent = turns
    .filter((t) => t && t.text)
    .slice(-maxTurns)
    .map(toMessage)
    .filter(Boolean);

  // A chat template dislikes a conversation that opens with her own turn.
  while (recent.length && recent[0].role === 'assistant') recent.shift();

  messages.push(...recent);

  const text = String(userText || '').trim();
  if (text) {
    const last = recent[recent.length - 1];
    if (!last || last.role !== 'user' || last.content.trim() !== text) {
      messages.push({ role: 'user', content: text });
    }
  }
  return messages;
}
