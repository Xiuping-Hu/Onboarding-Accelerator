export type UnsupportedAnswerSubject = 'information' | 'service' | 'unknown';

export const ASSISTANT_FAILURE_RESPONSE =
  "Sorry, I couldn't answer that right now. Please try again.";
export const UNAVAILABLE_HISTORY_RESPONSE = 'This earlier answer is unavailable.';

export const UNSUPPORTED_INFORMATION_RESPONSE =
  "I can't confirm that information. Please ask your manager or onboarding contact.";
export const UNSUPPORTED_SERVICE_RESPONSE = "Sorry, we don't offer that service.";
export const UNSUPPORTED_UNKNOWN_RESPONSE =
  'Which onboarding task or policy do you need help with?';

export function unsupportedAssistantResponse(subject: UnsupportedAnswerSubject): string {
  switch (subject) {
    case 'information':
      return UNSUPPORTED_INFORMATION_RESPONSE;
    case 'service':
      return UNSUPPORTED_SERVICE_RESPONSE;
    default:
      return UNSUPPORTED_UNKNOWN_RESPONSE;
  }
}
