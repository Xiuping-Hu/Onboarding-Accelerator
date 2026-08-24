import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ASSISTANT_FAILURE_RESPONSE,
  UNSUPPORTED_INFORMATION_RESPONSE,
  UNSUPPORTED_SERVICE_RESPONSE,
  UNSUPPORTED_UNKNOWN_RESPONSE,
  unsupportedAssistantResponse,
} from './assistantResponsePolicy';

void test('owns the fixed safe assistant response copy', () => {
  assert.equal(
    ASSISTANT_FAILURE_RESPONSE,
    "Sorry, I couldn't answer that right now. Please try again.",
  );
  assert.equal(unsupportedAssistantResponse('information'), UNSUPPORTED_INFORMATION_RESPONSE);
  assert.equal(unsupportedAssistantResponse('service'), UNSUPPORTED_SERVICE_RESPONSE);
  assert.equal(unsupportedAssistantResponse('unknown'), UNSUPPORTED_UNKNOWN_RESPONSE);
});

void test('safe fallback copy does not expose assistant internals', () => {
  for (const response of [
    ASSISTANT_FAILURE_RESPONSE,
    UNSUPPORTED_INFORMATION_RESPONSE,
    UNSUPPORTED_SERVICE_RESPONSE,
    UNSUPPORTED_UNKNOWN_RESPONSE,
  ]) {
    assert.doesNotMatch(
      response,
      /retriev|rag|chunk|embedding|context|source|model|provider|citation|stack|error/i,
    );
  }
});
