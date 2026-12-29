# Onboarding Accelerator browser extension

The Manifest V3 popup takes a user-selected passage or a typed question to an already open,
signed-in assistant. The user reviews the text in the popup, then decides whether to use, edit
or discard it in the workspace. Only the workspace's normal Send action submits a message.

## Build and load locally

Run these commands from the repository root with Node.js 22.15+ or 24. The runtime, build and
standalone tests need no package installation. The optional type check uses the repository's
TypeScript compiler.

```powershell
npm --prefix extension test
npm --prefix extension run typecheck
npm --prefix extension run build
```

The default target is `http://localhost:3000/workspace`. Use only a trusted local development
server. For an authorized deployment, review and change the single origin literal passed to
`workspaceUrl` in [draft.js](../extension/src/draft.js) before building. Use the exact canonical
HTTPS origin without a path, trailing slash, credentials, query or fragment. Review the resulting
URL in the build log and popup. Pages and popup input cannot supply another destination.

1. Use a separate local browser profile. Open `chrome://extensions` in
   [Chrome](https://developer.chrome.com/docs/extensions/get-started/tutorial/hello-world) or
   `edge://extensions` in [Edge](https://learn.microsoft.com/en-us/microsoft-edge/extensions/getting-started/extension-sideloading).
2. Enable Developer mode, choose **Load unpacked** and select `extension/dist/chrome` or
   `extension/dist/edge`. Each directory contains its own root manifest. For direct development
   you can also load `extension/src`. Reload the extension after a rebuild and pair again.
3. With the authorized workspace already signed in, open the exact target without a query or
   anchor. Wait for the assistant to load, open the extension and choose **Connect this tab**.
   Leave that tab open in the same window.
4. On another HTTP(S) page highlight a short non-sensitive passage or use **Pick an element**
   as described below. Open the extension and click **Use selection**, or type a description
   directly. Review the actual text and destination,
   check the privacy confirmation and click **Open draft in workspace**. Editing clears consent.
5. In the assistant review the imported draft. Choose **Use draft** to fill an empty composer or
   **Discard draft**. Verify the text before sending. Finish any pending review before importing
   another draft. **Disconnect** removes the window's pairing.

If page access fails, type directly. If pairing fails or the workspace moved, reloaded or closed,
manually copy any reviewed, non-sensitive text **before closing the popup**. Reconnect from the
workspace using **Disconnect** and **Connect this tab**. The extension never opens a login page,
creates a tab, reads the clipboard or retries delivery.

## Pick a single element

With an empty draft, choose **Pick an element**. The popup closes and a temporary crosshair
appears. Click directly on visible text in a heading, paragraph or other plain text element.
Alternatively, move the marker with the arrow keys, hold Shift for fine adjustment and press
Enter. No text is inspected while aiming. **Cancel** or Escape exits. The picker also closes on
loss of window focus, tab switch, navigation or after 30 seconds.

A successful choice creates a normal page highlight. Check it, reopen the extension and click
**Use selection** to bring it into the editable preview. Picking never opens the workspace or
checks the confirmation box. The page can observe its own selection. No draft, screenshot or
element reference is saved to carry it between popup openings.

The [picker](../extension/src/picker.js) accepts only a fully visible, single text node in an
ordinary top-level element. It checks rendered text rectangles and rejects covered or offscreen
sample points. It excludes interactive controls, forms, editable regions, frames, links, code,
mixed markup, masked text and elements marked hidden or private. If no text is highlighted, try
a shorter public passage or type a description manually. Never use a private page for testing.

## Element input and reusable preview

`readElementInput(element, gesture)` in [picker.js](../extension/src/picker.js) is a synchronous
extension module API. Call it in an explicitly armed handler in the same top-level HTTP(S)
document during a trusted primary click on the text or an Enter keydown on the focused element.
It returns a frozen `{ type: 'element', text }` for an eligible leaf of up to 1,000 UTF-16 code
units. Unsupported elements, unrelated targets, synthetic events and expired gestures return
`null`. The reader leaves the page selection untouched and never stores or sends a result.

The following example uses trusted local controls and a host-supplied render callback.

```js
import { readElementInput } from './picker.js';
import { bindDraftReview } from './draft.js';

const review = bindDraftReview({ draft, confirm, open, count, issue }, render);

function previewPickedElement(element, event) {
  return review.preview(readElementInput(element, event));
}
```

The installed overlay uses the same element reader inside the isolated script. The popup gets
only a success flag when the picker starts. The validated range stays on the page. **Use
selection** checks the current highlight again, including visibility and sensitive content,
then passes just the text to `review.preview`. No element, event, selector or page URL crosses
into the popup.

[bindDraftReview](../extension/src/draft.js) accepts either a local element result or highlighted
text in an empty editor. The host calls `review.render(connected, busy)` to update validation,
character count and button state. Typing or importing clears consent. Only the explicit checkbox
can set `review.reviewedText` for the current text. The host handles pairing and calls
`openDraft(draft.value, review.reviewedText)` only on the user's separate open action.

## Optional browser layout check for v0.2.0

After building, run `node extension/test/browser-check.mjs` from the repository root if Chrome,
Edge and a local Playwright package are available. Node can resolve the package from an existing
`NODE_PATH`. This check is separate from the dependency-free build and unit tests. It launches
each browser headlessly in a temporary profile, supplies the packaged files and a synthetic
article through offline route interception, and substitutes the extension APIs. It uses real
keyboard and mouse events without installing the extension or reading browser accounts.

Each browser renders six cases. The baseline is 370 × 600 CSS pixels. Other cases cover a
320-pixel forced-color viewport, narrow 246- and 185-pixel viewports at 1.5× and 2× device
scale, and page CSS zoom of 150% and 200%. The checks cover hover, focus, long text, warning
messages, popup width, the default height and the review button's keyboard reachability. Small
or magnified views may scroll vertically. The picker must preserve the article's position,
keep its marker aligned and support Escape, Tab to Cancel, mouse clicks and arrow keys plus
Enter. The direct reader must accept a real click and focused Enter and reject a scripted click.
Browser toolbar sizing and real permission prompts still require a local unpacked run.

## Workspace contract

[draftContract.js](../extension/src/draftContract.js) is the single source for the fragment
prefix, the UTF-16 limit and the decoded text checks. The popup and the
[workspace receiver](../apps/web/src/features/workspace/importedDraft.ts) each call
`draftProblem(text)` independently. It returns `null` for acceptable text or a fixed reason
code. It has no DOM, network, storage or package dependencies. Its type declarations stay
outside the ZIP.

The source lives beside the popup so that loading `extension/src` directly still works.
Include this source and its adjacent declaration file in a web build checkout. The web client
statically imports only that module and can be built without `extension/dist`. The extension
packages the same JavaScript file byte for byte. Browser permissions, pairing and confirmation
belong to the popup. The website handles routing, decoding and a separate user review.

- [platform.js](../extension/src/platform.js) pairs a top-level document by tab and document ID.
  It checks the exact pinned URL, `main#workspace-content[aria-busy="false"]` and
  `aside[data-slot="workspace-assistant-panel"]`. Both pairing and handoff stop when the tab
  reports a pending navigation or loading state, or the workspace disables its **Sign out**
  button during logout. These are readiness checks. Authentication and authorization remain
  the site's responsibility. The extension never checks cookies or calls a
  session API. Revalidate the same document and URL immediately before writing. A visible
  `section[aria-label="Imported draft"]` blocks another handoff.
- On explicit confirmation the extension sets only
  `location.hash = '#onboarding-draft=' + encodeURIComponent(text)` and activates the paired
  tab. The single payload is plain text, 1–1,000 UTF-16 code units, nonblank, with no silent
  truncation. For example, `Help #1? & +` becomes `#onboarding-draft=Help%20%231%3F%20%26%20%2B`.
  No source URL, title, DOM, selector, account, conversation ID or query parameter is added.
- The website handles both initial load and **hashchange** on `/workspace`. Treat every
  fragment as untrusted. Ignore unrelated anchors. For the recognized prefix, capture the payload
  and immediately call `history.replaceState(history.state, '', location.pathname + location.search)`,
  including on rejected input. Decode once with `decodeURIComponent`, reject malformed escapes,
  extra parameters, empty, oversized, hidden-control and sensitive text. Render as plain text only.
- Keep the pending review in memory. Preserve any prior draft and existing composer text.
  Require a separate user action to insert the text and another to send. Never log the
  fragment, persist it, pass it through a redirect or send it to analytics or a chat endpoint.
  A successful hash write confirms only that the browser changed the fragment. Check the
  workspace preview. If the site lacks a receiver, remove the fragment and use manual entry.

## Privacy and review

The popup uses [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)
and [scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting) for explicit
actions in the top frame. Use a Chromium version supporting document IDs (Chrome 106+).
**Use selection** verifies the highlighted text again before importing it into the popup.
It must be in one text node outside forms, editable regions, ARIA text or numeric inputs,
script/style tags and explicitly hidden elements. CSS-masked selections are rejected before
reading the text. Frames, protected pages and unsupported selections fall back to manual
editing. The picker and popup check for common credential patterns, email addresses, long
numeric identifiers, labelled account details, links, markup and selectors. The same checks
apply after edits. Pattern matching may flag ordinary text and cannot recognize every name or
confidential detail. Never select or enter private material.

The `storage` permission is used only for [storage.session](https://developer.chrome.com/docs/extensions/reference/api/storage)
with a window key and `{ tabId, documentId }`. Reloading the extension or restarting the browser
clears it. No draft is stored by the extension. There are no host permissions, background
workers, persistent content scripts, telemetry, remote assets or runtime logs. The
[URL fragment](https://developer.mozilla.org/en-US/docs/Web/URI/Reference/Fragment) stays out of
HTTP requests, but page scripts, browser history and anyone viewing the address bar may see it
until cleared. URL encoding provides no confidentiality.

### Local review checklist

- Run the standalone tests. They exercise the selection and delivery functions in isolated
  JavaScript contexts with simulated browser APIs, including access denial, document changes,
  consent mismatch, picker cleanup, synthetic clicks, keyboard targeting and a pending review.
  To rerun only the packaging checks, run
  `node --test --test-concurrency=2 extension/test/package.test.mjs` at the repository root.
  This rebuilds both archives, compares each ZIP entry with its source and unpacked file,
  checks header names and CRCs, and verifies identical reproducible builds. Separate temporary
  fixtures exercise stale output, missing local imports, unsafe manifest changes and synthetic
  fragment text pasted into invalid configuration. The fixtures never use a real selection.
- With the web dependencies installed, run
  `node --import tsx --test --test-concurrency=2 src/features/workspace/importedDraft.test.ts src/lib/extensionHandoff.integration.test.ts`
  from `apps/web`. The tests exercise direct fragments and the popup-to-composer flow, including
  rejected text, malformed encoding, ordinary anchors and single submission after review.
- With the optional browser prerequisites, run
  `node --test --test-concurrency=1 extension/test/offline-handoff.mjs` after building. It loads
  each ZIP in a temporary profile, picks synthetic text through the popup and checks that only
  the paired workspace can receive the draft. Login, wrong-origin and stale tabs must fail.
- In both browsers use synthetic text such as `Help #1? & +`. Verify no injection on popup
  open, no automatic send, immediate fragment removal, no overwrite and a working discard.
  Try the mouse and keyboard picker, cancel it and switch tabs while it is open. Confirm the
  next click works normally. Try a form selection, an internal page and a 1,001-character
  draft. Inspect the extension and workspace Network panels for unexpected draft traffic.
- Inspect `[extension]` build output for permission validation, version, pinned URL, SHA-256,
  each browser's packaging stage and errors. The build checks both unpacked directories for
  stale entries before writing either package. Failure logs identify the stage without echoing
  raw input or parser errors. If the build exits nonzero, review the reported stage and rerun
  the build before using any existing output. Both browsers use the same
  reviewed code, so `extension/dist/chrome.zip` and `extension/dist/edge.zip` should match.
  Each contains only `manifest.json`, `popup.html`, `popup.css`, `popup.js`, `picker.js`, `platform.js`,
  `draft.js` and `draftContract.js`. The build does not sign, upload, submit or publish anything.
  Local package checks provide no evidence of store review or certification.
