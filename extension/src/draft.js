/* global URL */
import { draftProblem, LIMIT, sensitivePatterns } from './draftContract.js';
export { LIMIT };

/** @param {string} origin */
export function workspaceUrl(origin) {
  const site = new URL(origin);
  if (
    site.origin !== origin ||
    (origin !== 'http://localhost:3000' &&
      (site.protocol !== 'https:' || !/^[a-z0-9.-]+$/.test(site.hostname)))
  ) {
    throw new Error('Pin a canonical HTTPS origin or the local development origin.');
  }
  return origin + '/workspace';
}

// Set only in reviewed source. Neither the popup nor the page can choose a destination.
export const WORKSPACE = workspaceUrl('http://localhost:3000');

// Only reviewed pattern sources cross into the isolated page, never executable code.
export const SENSITIVE = new RegExp(
  sensitivePatterns.map((pattern) => pattern.source).join('|'),
  'iu',
);

const messages = {
  length: 'Shorten the draft to 1,000 characters.',
  empty: 'Enter a short description first.',
  characters: 'Remove hidden or invalid characters.',
  sensitive: 'Remove links, markup, selectors and private details.',
};

/** @param {unknown} text */
export function draftIssue(text) {
  const issue = draftProblem(text);
  return issue ? messages[issue] : '';
}

/**
 * Shared review controls for a local element result, a selection or typed text.
 * The host owns pairing and delivery. This component never submits anything.
 * @param {{draft:HTMLTextAreaElement,confirm:HTMLInputElement,open:HTMLButtonElement,count:HTMLElement,issue:HTMLElement}} controls
 * @param {()=>void} onChange
 */
export function bindDraftReview({ draft, confirm, open, count, issue }, onChange) {
  /** @type {string | null} */
  let reviewed = null;
  function reset() {
    confirm.checked = false;
    reviewed = null;
    onChange();
  }
  draft.oninput = reset;
  confirm.onchange = () => {
    reviewed = confirm.checked && !confirm.disabled ? draft.value : null;
    onChange();
  };
  return {
    reset,
    get reviewedText() {
      return confirm.checked && reviewed === draft.value ? reviewed : null;
    },
    /** @param {string | {type:'element',text:string} | null} input */
    preview(input) {
      const text =
        typeof input === 'string' ? input : input?.type === 'element' ? input.text : null;
      if (draft.value || typeof text !== 'string' || draftIssue(text)) return false;
      draft.value = text;
      reset();
      return true;
    },
    /** @param {boolean} connected @param {boolean} busy */
    render(connected, busy) {
      const problem = draftIssue(draft.value);
      count.textContent = draft.value.length + ' / ' + LIMIT.toLocaleString('en-US');
      issue.textContent = draft.value ? problem : '';
      draft.readOnly = busy;
      confirm.disabled = busy || !!problem || !connected;
      open.disabled = confirm.disabled || this.reviewedText === null;
    },
  };
}
