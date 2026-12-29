export const DRAFT_PREFIX: string;
export const LIMIT: number;
export const sensitivePatterns: readonly RegExp[];
export function draftProblem(text: unknown): 'empty' | 'length' | 'characters' | 'sensitive' | null;
