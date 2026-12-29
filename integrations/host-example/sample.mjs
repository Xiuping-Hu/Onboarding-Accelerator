// Synthetic data shared by both offline hosts.
export const question = 'Where do I request access?';
export const content = 'Use the portal.';
export const sources = [
  {
    id: 'it',
    title: 'Example handbook',
    excerpt: 'In the portal, select “Request access” and choose your team.',
  },
];
export const citationSegments = [{ markdown: content, sourceIds: ['it'] }];
export const createdAt = '2026-01-01T00:00:00Z';
export const session = {
  id: 'example/one',
  title: 'Demo',
  revision: 0,
  createdAt,
  updatedAt: createdAt,
  settings: { webSearchEnabled: false },
  guide: { rootNodeIds: [], nodes: {}, expandedNodeIds: [] },
  chatHistory: [],
};
export const path = '/api/sessions/example%2Fone';
export const replyId = '2bdec361-2f4f-4d72-a20b-39beb9cd50d9';
export const saved = {
  ...session,
  revision: 1,
  chatHistory: [
    { id: 'u1', role: 'user', content: question, createdAt },
    { id: replyId, role: 'assistant', content, createdAt, sources, citationSegments },
  ],
};
