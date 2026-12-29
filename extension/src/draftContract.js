// This source is consumed directly by both the workspace and the standalone MV3 popup.
export const DRAFT_PREFIX = '#onboarding-draft=';
export const LIMIT = 1000;

export const sensitivePatterns = Object.freeze([
  /\b(?:password|passcode|secret|token|api[-_ ]?key|authorization|cookie)["']?\s*[:=]\s*\S/iu,
  /(?:(?:access|refresh|id)[-_ ]token|client[-_ ]secret)["']?\s*[:=]|\bbearer\s+\S/iu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|https?:\/\/[^\s/?#]*@/iu,
  /\b(?:gh[pousr]_|sk-(?:proj-)?|AKIA)[a-z0-9_-]{16,}|\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+/iu,
  /[?&](?:sig|key|code|auth|signature)=\S/iu,
  /[^\s@]+@[^\s@]+\.[^\s@]+|\d{9,}/iu,
  /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|javascript:|data:\w+\/)|(?:^|\s)\/\/\S+/iu,
  /\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?=[/?#\s]|$)/iu,
  /<\/?[a-z][^>]*>|<!--|(?:^|[\s>])(?:[.#][\p{L}_-]|\[[\w:-]+(?:[~|*^$]?=|\]))/iu,
  /\b[a-z][\w-]*#[\p{L}_-]/iu,
  /\b(?:user|employee|account|tenant|staff|customer)[ _-]?(?:id|number|name)?\s*[:=]\s*\S/iu,
  /(?:姓名|用户名|账号|员工编号|工号|身份证号)\s*[:：=]\s*\S/u,
]);

/**
 * Validate decoded plain text only. Keep transport, consent and UI copy in each caller.
 * @param {unknown} text
 */
export function draftProblem(text) {
  if (typeof text !== 'string') return 'empty';
  if (text.length > LIMIT) return 'length';
  if (!text.trim()) return 'empty';
  if (/[\p{Cc}\p{Cs}\p{Bidi_Control}\u200b]/u.test(text.replace(/[\n\r\t]/g, ''))) {
    return 'characters';
  }
  if (sensitivePatterns.some((pattern) => pattern.test(text))) return 'sensitive';
  return null;
}
