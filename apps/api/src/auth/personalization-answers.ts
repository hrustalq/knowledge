import type { PersonalProfile, PersonalizationAnswer } from '@knowledge/contracts';

// Stable keys keep each capability and experience rating independent of
// array order. Goals are one ordered multi-select (primary first).
export function listedAnswers(profile: PersonalProfile): PersonalizationAnswer[] {
  const result: PersonalizationAnswer[] = [];
  if (profile.goals?.length) result.push({ key: 'goals', value: profile.goals });
  if (profile.responsibilities) result.push({ key: 'responsibilities', value: profile.responsibilities });
  if (profile.preferredMethodology) result.push({ key: 'preferredMethodology', value: profile.preferredMethodology });
  for (const { domain, level } of profile.experience ?? []) result.push({ key: 'experience.' + domain, value: level });
  for (const { capabilityId, interest } of profile.interests ?? []) result.push({ key: 'interests.' + capabilityId, value: interest });
  return result;
}

/** Only called for a key found in listedAnswers. Never use caller input as a property name. */
export function eraseListedAnswer(profile: PersonalProfile, key: string): void {
  if (key === 'goals') delete profile.goals;
  if (key === 'responsibilities') delete profile.responsibilities;
  if (key === 'preferredMethodology') delete profile.preferredMethodology;
  if (key.startsWith('experience.')) {
    profile.experience = profile.experience?.filter(item => 'experience.' + item.domain !== key);
    if (!profile.experience?.length) delete profile.experience;
  }
  if (key.startsWith('interests.')) {
    profile.interests = profile.interests?.filter(item => 'interests.' + item.capabilityId !== key);
    if (!profile.interests?.length) delete profile.interests;
  }
}
