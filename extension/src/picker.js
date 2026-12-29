/* global document, window, location, getComputedStyle, AbortController, setTimeout, clearTimeout, HTMLElement, MouseEvent, KeyboardEvent */
import { LIMIT, SENSITIVE } from './draft.js';

const blocked =
  'form,input,textarea,select,button,label,option,iframe,object,embed,script,style,noscript,[contenteditable],' +
  '[role~="textbox" i],[role~="searchbox" i],[role~="combobox" i],[role~="spinbutton" i],[role~="form" i],' +
  '[inert],[hidden],[aria-hidden="true" i],[data-sensitive],[data-private],' +
  '[data-user-id],[data-account-id],[data-email],[itemprop~="email" i],[autocomplete],' +
  'a,code,pre,[role~="button" i],[role~="link" i],[role~="checkbox" i],[role~="switch" i]';

export const pagePolicy = Object.freeze({
  limit: LIMIT,
  blocked,
  sensitive: SENSITIVE.source,
});

/**
 * Convert one targeted, trusted click or focused Enter into a local preview value.
 * No selection changes, storage, messaging or navigation. Call synchronously in the handler.
 * @param {Element} element
 * @param {MouseEvent | KeyboardEvent} gesture
 */
export function readElementInput(element, gesture) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  const result = runPageInput(pagePolicy, { element, gesture });
  return result && typeof result === 'object' ? result : null;
}

/**
 * Chrome serializes this function without its imports. The picker and local reader therefore
 * share one implementation here. Only the literal actions and policy cross the extension boundary.
 * @param {typeof pagePolicy} policy
 * @param {'pick'|'selection'|{element: Element, gesture: MouseEvent | KeyboardEvent}} action
 */
export function runPageInput({ limit, blocked, sensitive }, action) {
  /** @param {Element} element */
  function readable(element) {
    if (
      element.closest(blocked) ||
      ('isContentEditable' in element && element.isContentEditable) ||
      element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false
    )
      return false;
    for (
      let parent = /** @type {Element | null} */ (element);
      parent;
      parent = parent.parentElement
    ) {
      const style =
        typeof getComputedStyle === 'function'
          ? getComputedStyle(parent)
          : document.defaultView?.getComputedStyle(parent);
      if (!style) return false;
      const security = style.getPropertyValue('-webkit-text-security');
      if (
        style.display === 'none' ||
        (style.visibility && style.visibility !== 'visible') ||
        style.contentVisibility === 'hidden' ||
        (style.opacity && Number(style.opacity) < 0.1) ||
        (security && security !== 'none') ||
        [style.filter, style.clipPath, style.maskImage].some(
          (value) => value && value !== 'none',
        ) ||
        [style.color, style.webkitTextFillColor].some(
          (value) => /transparent|(?:,|\/)\s*0\)$/.test(value) && !/^rgb\(/.test(value),
        )
      )
        return false;
    }
    return true;
  }

  /** @param {Range} range */
  function prose(range) {
    const text = range.toString();
    if (
      !text.trim() ||
      text.length > limit ||
      /[\p{Cc}\p{Cs}\p{Bidi_Control}\u200b]/u.test(text.replace(/[\n\r\t]/g, '')) ||
      new RegExp(sensitive, 'iu').test(text)
    )
      return '';
    return text;
  }

  /**
   * @param {Range} range
   * @param {Element} target
   * @param {{x:number,y:number}} [point]
   */
  function visibleRange(range, target, point) {
    const rects = Array.from(range.getClientRects());
    if (!rects.length) return false;
    let onText = !point;
    for (const rect of rects) {
      if (
        rect.width < 2 ||
        rect.height < 3 ||
        rect.top < 0 ||
        rect.left < 0 ||
        rect.right > window.innerWidth ||
        rect.bottom > window.innerHeight
      )
        return false;
      const middle = rect.top + rect.height / 2;
      for (const x of [rect.left + 1, rect.left + rect.width / 2, rect.right - 1]) {
        if (document.elementFromPoint(x, middle) !== target) return false;
      }
      if (
        point &&
        point.x >= rect.left &&
        point.x <= rect.right &&
        point.y >= rect.top &&
        point.y <= rect.bottom
      )
        onText = true;
    }
    return onText;
  }

  // This branch runs again on "Use selection", even when the picker prepared the highlight.
  function selectedProse() {
    if (document.activeElement?.closest(blocked)) return '';
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return '';
    const range = selection.getRangeAt(0);
    const node = range.startContainer;
    const parent = node.parentElement;
    if (
      node.nodeType !== 3 ||
      node !== range.endContainer ||
      node.getRootNode() !== document ||
      !parent ||
      range.endOffset - range.startOffset > limit ||
      !readable(parent) ||
      (typeof range.getClientRects === 'function' && !visibleRange(range, parent))
    )
      return '';
    return prose(range);
  }

  /**
   * Only the installed overlay can supply the keyboard marker coordinates. A direct caller
   * must pass the element receiving the original event. Keep the Range in this document.
   * @param {Element | null} target
   * @param {MouseEvent | KeyboardEvent} event
   * @param {Range} range
   * @param {{x:number,y:number}} [markerPoint]
   */
  function elementInput(target, event, range, markerPoint) {
    if (
      !(target instanceof HTMLElement) ||
      target.ownerDocument !== document ||
      target.getRootNode() !== document ||
      !(event instanceof MouseEvent || event instanceof KeyboardEvent) ||
      !event.isTrusted ||
      !event.eventPhase ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      (!markerPoint && event.target !== target)
    )
      return null;
    let point = markerPoint;
    if (event instanceof MouseEvent) {
      if (event.type !== 'click' || event.button !== 0) return null;
      point = { x: event.clientX, y: event.clientY };
    } else if (
      event.type !== 'keydown' ||
      event.key !== 'Enter' ||
      event.repeat ||
      (!markerPoint && document.activeElement !== target)
    )
      return null;
    if (
      !/^(p|span|h[1-6]|li|dt|dd|div|strong|em|b|i|small|figcaption|blockquote|th|td)$/.test(
        target.localName,
      ) ||
      target.childNodes.length !== 1 ||
      !readable(target)
    )
      return null;
    const node = target.firstChild;
    if (!node || node.nodeType !== 3 || /** @type {Text} */ (node).length > limit) return null;
    range.selectNodeContents(node);
    if (!visibleRange(range, target, point)) return null;
    const text = prose(range);
    return text ? Object.freeze({ type: 'element', text }) : null;
  }

  const webPage = ['http:', 'https:'].includes(location.protocol);
  if (action === 'selection') {
    const view = typeof window === 'undefined' ? document.defaultView : window;
    if (!webPage || (view?.top && view.top !== view) || document.visibilityState === 'hidden')
      return '';
    return selectedProse();
  }
  if (!webPage || window.top !== window || document.visibilityState !== 'visible')
    return action === 'pick' ? false : null;
  if (action !== 'pick')
    return elementInput(action.element, action.gesture, document.createRange());
  const id = 'oa-pick-visible-text';
  if (document.getElementById(id)) return false;
  const original = location.href;
  const dialog = document.createElement('dialog');
  dialog.id = id;
  dialog.setAttribute('aria-label', 'Pick visible text for an onboarding draft');
  Object.assign(dialog.style, {
    position: 'fixed',
    inset: '0',
    margin: '0',
    padding: '0',
    border: 'none',
    width: '100%',
    height: '100%',
    maxWidth: 'none',
    maxHeight: 'none',
    background: 'transparent',
    cursor: 'crosshair',
    overflow: 'hidden',
  });
  const help = document.createElement('div');
  help.tabIndex = -1;
  help.textContent = 'Click text or use arrows + Enter. Reopen → Use selection. ';
  Object.assign(help.style, {
    position: 'fixed',
    top: '12px',
    left: '50%',
    transform: 'translateX(-50%)',
    width: 'max-content',
    boxSizing: 'border-box',
    maxWidth: 'calc(100% - 16px)',
    maxHeight: 'calc(50% - 16px)',
    overflow: 'auto',
    overflowWrap: 'anywhere',
    padding: '8px',
    borderRadius: '8px',
    background: '#202639',
    color: 'white',
    font: '14px/1.5 system-ui',
    cursor: 'default',
  });
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel (Esc)';
  Object.assign(cancel.style, { background: 'white', color: '#202639', cursor: 'pointer' });
  const marker = document.createElement('span');
  marker.setAttribute('aria-hidden', 'true');
  Object.assign(marker.style, {
    position: 'fixed',
    pointerEvents: 'none',
    transform: 'translate(-50%, -50%)',
    width: '9px',
    height: '9px',
    borderRadius: '50%',
    border: '2px solid #483ac1',
    boxShadow: '0 0 0 2px white',
  });
  let x = Math.floor(window.innerWidth / 2);
  let y = Math.floor(window.innerHeight / 2);
  function aim() {
    // Percentages keep the marker on the hit-test coordinates under inherited CSS zoom.
    marker.style.left = (x / window.innerWidth) * 100 + '%';
    marker.style.top = (y / window.innerHeight) * 100 + '%';
  }
  aim();
  help.append(cancel);
  dialog.append(marker, help);
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const timer = setTimeout(cleanup, 30000);
  function cleanup() {
    controller.abort();
    clearTimeout(timer);
    if (dialog.open) dialog.close();
    dialog.remove();
  }

  /** @param {MouseEvent | KeyboardEvent} event @param {number} px @param {number} py */
  function choose(event, px, py) {
    cleanup();
    if (location.href !== original || document.visibilityState !== 'visible') return;
    const selection = document.getSelection();
    if (!selection) return;
    selection.removeAllRanges();
    const range = document.createRange();
    const input = elementInput(document.elementFromPoint(px, py), event, range, { x: px, y: py });
    if (input) selection.addRange(range);
  }

  dialog.addEventListener(
    'click',
    (event) => {
      if (!event.isTrusted) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.target === cancel) cleanup();
      else if (event.target === dialog && event.button === 0)
        choose(event, event.clientX, event.clientY);
    },
    options,
  );
  dialog.addEventListener(
    'keydown',
    (event) => {
      if (!event.isTrusted || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Enter' && event.target === cancel) return;
      const step = event.shiftKey ? 2 : 16;
      switch (event.key) {
        case 'Escape':
          cleanup();
          break;
        case 'Enter':
          choose(event, x, y);
          break;
        case 'ArrowLeft':
          x = Math.max(1, x - step);
          break;
        case 'ArrowRight':
          x = Math.min(window.innerWidth - 1, x + step);
          break;
        case 'ArrowUp':
          y = Math.max(1, y - step);
          break;
        case 'ArrowDown':
          y = Math.min(window.innerHeight - 1, y + step);
          break;
        default:
          return;
      }
      event.preventDefault();
      event.stopPropagation();
      aim();
    },
    options,
  );
  dialog.addEventListener('cancel', cleanup, options);
  dialog.addEventListener('close', cleanup, options);
  document.addEventListener('visibilitychange', cleanup, options);
  for (const name of ['pagehide', 'popstate', 'hashchange', 'blur']) {
    window.addEventListener(name, cleanup, options);
  }
  if ('navigation' in window) {
    /** @type {EventTarget} */ (window.navigation).addEventListener('navigate', cleanup, options);
  }
  try {
    document.documentElement.append(dialog);
    dialog.showModal();
    // Chromium otherwise gives Enter to the first button, cancelling the keyboard pick.
    help.focus({ preventScroll: true });
    return true;
  } catch {
    cleanup();
    return false;
  }
}
