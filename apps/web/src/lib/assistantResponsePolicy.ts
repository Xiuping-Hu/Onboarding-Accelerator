export type UnsupportedAnswerSubject = 'information' | 'service' | 'unknown';

export const ASSISTANT_FAILURE_RESPONSE =
  "Sorry, I couldn't answer that right now. Please try again.";

export const UNSUPPORTED_INFORMATION_RESPONSE = "Sorry, we don't have that information.";
export const UNSUPPORTED_SERVICE_RESPONSE = "Sorry, we don't offer that service.";
export const UNSUPPORTED_UNKNOWN_RESPONSE =
  "Sorry, we don't have that kind of service or information.";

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
