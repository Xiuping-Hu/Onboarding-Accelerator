/* global document, location */
import { draftIssue, WORKSPACE } from './draft.js';
import { DRAFT_PREFIX } from './draftContract.js';
import { runPageInput, pagePolicy } from './picker.js';

// During a redirect, url may still describe the previous signed-in document.
/** @param {ExtensionTab} tab */
function readyWorkspace(tab) {
  return tab.url === WORKSPACE && !tab.pendingUrl && tab.status !== 'loading';
}

/**
 * @param {string} expectedUrl
 * @param {string} fragment
 */
function visitWorkspace(expectedUrl, fragment) {
  if (
    location.href !== expectedUrl ||
    document.querySelector('button[aria-label="Sign out"]:disabled') ||
    !document.querySelector('main#workspace-content[aria-busy="false"]') ||
    !document.querySelector('aside[data-slot="workspace-assistant-panel"]')
  )
    return false;
  if (fragment) {
    if (document.querySelector('section[aria-label="Imported draft"]')) return false;
    location.hash = fragment;
  }
  return true;
}

/** @param {typeof chrome} api */
export async function browserSession(api) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || tab.incognito) throw new Error('No eligible tab.');
  const tabId = tab.id;
  const key = 'workspace-' + tab.windowId;
  const storage = api.storage.session;
  let binding = (await storage.get(key))[key];

  return {
    get connected() {
      return !!binding;
    },

    async connect() {
      if (tab.url !== WORKSPACE) return false;
      try {
        if (!readyWorkspace(await api.tabs.get(tabId))) return false;
        const [page] = await api.scripting.executeScript({
          target: { tabId },
          func: visitWorkspace,
          args: [WORKSPACE, ''],
        });
        if (!page?.result || !page.documentId || page.frameId !== 0) return false;
        const pair = { tabId, documentId: page.documentId };
        await storage.set({ [key]: pair });
        binding = pair;
        return true;
      } catch {
        return false;
      }
    },

    async disconnect() {
      await storage.remove(key);
      binding = undefined;
    },

    async readSelection() {
      try {
        const [page] = await api.scripting.executeScript({
          target: { tabId },
          func: runPageInput,
          args: [pagePolicy, 'selection'],
        });
        const text = page?.result ?? '';
        return page?.frameId === 0 && typeof text === 'string' && !draftIssue(text) ? text : '';
      } catch {
        return '';
      }
    },

    async pickElement() {
      try {
        const [page] = await api.scripting.executeScript({
          target: { tabId },
          func: runPageInput,
          args: [pagePolicy, 'pick'],
        });
        return page?.frameId === 0 && page.result === true;
      } catch {
        return false;
      }
    },

    /**
     * @param {string} text
     * @param {string | null} reviewed
     */
    async openDraft(text, reviewed) {
      if (!binding || typeof text !== 'string' || text !== reviewed || draftIssue(text))
        return false;
      const target = binding.tabId;
      try {
        const workspace = await api.tabs.get(target);
        if (workspace.windowId !== tab.windowId || !readyWorkspace(workspace)) return false;
        const [page] = await api.scripting.executeScript({
          target: { tabId: target, documentIds: [binding.documentId] },
          func: visitWorkspace,
          args: [WORKSPACE, DRAFT_PREFIX + encodeURIComponent(text)],
        });
        if (!page?.result) return false;
      } catch {
        return false;
      }
      // A focus failure after the fragment changed must not cause another handoff.
      await api.tabs.update(target, { active: true }).catch(() => {});
      return true;
    },
  };
}
