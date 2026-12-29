/** Unknown settings must never silently select a billable provider. */
export function isHobbyProfile(): boolean {
  const profile = process.env.DEPLOYMENT_PROFILE?.trim();
  if (profile === undefined || profile === 'standard') return false;
  if (profile === 'hobby') return true;
  throw new Error('DEPLOYMENT_PROFILE must be either "standard" or "hobby"');
}
