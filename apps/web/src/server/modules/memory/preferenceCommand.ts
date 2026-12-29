import { MAX_COMMAND_CHARS } from './memoryLimits';

export interface ReplyPreferences {
  length?: 'concise' | 'detailed';
  format?: 'bullet points' | 'numbered steps' | 'paragraphs';
  language?: 'English' | 'Chinese' | 'Afrikaans';
}

// Missing fields are unchanged. A null field revokes a previous choice.
export type PreferenceChange = { [K in keyof ReplyPreferences]: ReplyPreferences[K] | null };

const choices: [RegExp, ReplyPreferences][] = [
  [
    /^(?:(?:short|concise|brief) (?:answers|replies|responses)|简洁的?回答)$/,
    { length: 'concise' },
  ],
  [/^(?:detailed (?:answers|replies|responses)|详细的?回答)$/, { length: 'detailed' }],
  [/^(?:bullet points|bulleted lists|分点回答)$/, { format: 'bullet points' }],
  [/^(?:numbered steps|编号步骤)$/, { format: 'numbered steps' }],
  [/^(?:paragraphs|分段回答)$/, { format: 'paragraphs' }],
  [/^(?:(?:(?:answers|replies|responses) in )?english|用?英文回答)$/, { language: 'English' }],
  [/^(?:(?:(?:answers|replies|responses) in )?chinese|用?中文回答)$/, { language: 'Chinese' }],
  [/^(?:(?:answers|replies|responses) in )?afrikaans$/, { language: 'Afrikaans' }],
];

export function preferenceCommand(content: string): PreferenceChange | undefined {
  if (content.length > MAX_COMMAND_CHARS || /[\r\n]/u.test(content)) return;
  const text = content
    .trim()
    .toLowerCase()
    .replace(/ +/g, ' ')
    .replace(/[.!。！]$/u, '');
  const forget = /^(?:please )?forget (.+)$/.exec(text)?.[1] ?? /^请?忘记(.+)$/.exec(text)?.[1];
  if (forget) {
    if (/^(?:(?:all )?my preferences|everything|(?:我的)?(?:所有)?偏好)$/.test(forget)) {
      return { length: null, format: null, language: null };
    }
    if (/^(?:my length preference|(?:我的)?长度偏好)$/.test(forget)) return { length: null };
    if (/^(?:my format preference|(?:我的)?格式偏好)$/.test(forget)) return { format: null };
    if (/^(?:my language preference|(?:我的)?语言偏好)$/.test(forget)) return { language: null };
    const field = /^(?:(?:that )?i prefer |my preference for )(.+)$/.exec(forget)?.[1];
    const choice = field && choices.find(([pattern]) => pattern.test(field))?.[1];
    if (choice) {
      if (choice.length) return { length: null };
      if (choice.language) return { language: null };
      return { format: null };
    }
    return;
  }

  const choice =
    /^(?:please )?(?:remember|save)[:,]? (?:that )?(?:i (?:now )?prefer |my preference for )(.+)$/.exec(
      text,
    )?.[1] ?? /^请?记住[，,：:]?我(?:喜欢|偏好)(.+)$/.exec(text)?.[1];
  if (choice) return choices.find(([pattern]) => pattern.test(choice))?.[1];
}
