/** Unknown settings must never silently select a billable provider. */
export function isHobbyProfile(): boolean {
  const profile = process.env.DEPLOYMENT_PROFILE?.trim();
  if (profile === undefined || profile === 'standard') return false;
  if (profile === 'hobby') return true;
  throw new Error('DEPLOYMENT_PROFILE must be either "standard" or "hobby"');
}

/** Keep a hosted Hobby deployment on its existing, reviewed index. */
export function existingIndexOnly(): boolean {
  const value = process.env.HOBBY_EXISTING_INDEX_ONLY;
  if (value === undefined || value === 'false') return false;
  if (value === 'true' && isHobbyProfile()) return true;
  throw new Error(
    'HOBBY_EXISTING_INDEX_ONLY must be false or enabled only with DEPLOYMENT_PROFILE=hobby',
  );
}
