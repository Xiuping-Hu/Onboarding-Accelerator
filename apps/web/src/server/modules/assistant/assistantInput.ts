import { z } from 'zod';
import { isHobbyProfile } from '../../deploymentProfile';

export function assistantMessage(schema = z.string().min(1)) {
  return schema.refine((text) => !isHobbyProfile() || text.length <= 4_000, {
    message: 'Please shorten your question to 4,000 characters or fewer.',
  });
}
