# Optional Slate draft editor

`@onboarding/slate-draft` is a private React component for a separate draft review step.
The editor keeps text, formatting and undo history in memory. Only **Use draft** calls
`onConfirm(message)`. The host decides whether and when to send. Opening, typing, pasting,
pressing Enter and changing formatting never send a message.

This folder is outside the root npm workspaces. It does not replace the workspace textarea,
change its buttons, import the SDK at runtime or require a server. Use Node 24 and npm with
React and React DOM 19.2.8. The lockfile pins the editor and test dependencies.

## Install and test

From `integrations/slate-draft` in PowerShell, use two empty npm configuration files and
a package-local cache. Only the initial install needs the official npm registry.

```powershell
New-Item -ItemType Directory -Force .npm-local | Out-Null
foreach ($name in 'user.npmrc','global.npmrc') {
  $file = Join-Path $PWD ".npm-local/$name"
  if (!(Test-Path -LiteralPath $file)) { New-Item -ItemType File $file | Out-Null }
  if ((Get-Item -LiteralPath $file).Length) { throw "Expected empty local npm config" }
}
$env:NPM_CONFIG_USERCONFIG = Join-Path $PWD '.npm-local/user.npmrc'
$env:NPM_CONFIG_GLOBALCONFIG = Join-Path $PWD '.npm-local/global.npmrc'
$env:NPM_CONFIG_CACHE = Join-Path $PWD '.npm-local/cache'
$options = @('--workspaces=false','--registry=https://registry.npmjs.org/','--ignore-scripts','--no-audit','--no-fund')
npm.cmd ci @options
npm.cmd test --offline @options
npm.cmd run check:sdk --offline @options
npm.cmd pack --dry-run --offline @options
```

`npm test` builds only this package, then runs the DOM demo and conversion tests. The tests
use real Slate editors in JSDOM, synthetic selections and composition events. They check
clipboard formats, marks, history, size limits, keyboard interaction, host form isolation,
confirmation, remounts and the absence of fetch and browser storage writes. JSDOM does not
exercise the OS input method or browser layout. After the first install, `npm.cmd ci --offline
@options` can also repopulate local dependencies from the cache.

`check:sdk` runs after compilation inside this repository. It checks the callback and
converter against the actual [SDK export](../../packages/assistant-sdk/index.ts) and
[ChatRequest](../../packages/shared/src/index.ts) without importing a transport at runtime.
Consumers only need the built package.

## Use in a host

Run `npm.cmd pack --offline @options` after the build to create a local tarball. A separate
host with matching React peers can install the tarball as a file dependency. Use the
tarball to share the host's React instance. No publication is required.

```tsx
import { useState } from 'react';
import { DraftEditor } from '@onboarding/slate-draft';
import '@onboarding/slate-draft/styles.css';

export function Composer({ sessionId }: { sessionId: string }) {
  return <SessionComposer key={sessionId} />;
}

function SessionComposer() {
  const [message, setMessage] = useState('');
  return (
    <>
      <DraftEditor onConfirm={setMessage} />
      <label>
        Message
        <textarea value={message} onChange={(event) => setMessage(event.target.value)} />
      </label>
    </>
  );
}
```

Use the callback to fill the `message` string of a future SDK `ChatRequest`. Keep sending
behind the host's own explicit action. A session key remounts the editor and composer,
discarding their previous content. To try the included read-only composer preview, render
`<DraftDemo />` from `@onboarding/slate-draft/demo` with the same stylesheet.

- `initialText` is optional, read once at mount and must be a valid plain string. Invalid or
  oversized initial values throw a generic `TypeError`.
- `MAX_DRAFT_LENGTH` is 1,000 UTF-16 units, including paragraph breaks. This local limit
  follows the workspace's imported draft size. The SDK defines `message` as a string.
  Oversized edits are rejected whole. Paste reads only `text/plain`. Copy and cut export
  only `text/plain`. Dropped content is ignored.
- `toPlainText(value)` accepts an array of Slate paragraphs such as
  `[{ type: 'paragraph', children: [{ text: '你好', bold: true }] }]`. The only optional
  text marks are boolean `bold` and `italic`. It joins leaves, uses LF between paragraphs
  and preserves spaces. Blank or invisible-only drafts, unsupported nodes or fields,
  HTML-shaped tags, disallowed control characters and over-limit drafts return `null`.
  Use the result as text or a textarea value. Never pass it to an HTML renderer.
- Select text and use **Bold** or **Italic**, or use Ctrl/Cmd+B and Ctrl/Cmd+I.
  Undo with Ctrl/Cmd+Z. Redo with Ctrl/Cmd+Shift+Z or Ctrl+Y. Tab enters the toolbar
  once. Left, Right, Home and End move between controls. Enter or Space activates a
  focused button. IME composition suspends formatting and confirmation.

## Version sources

The official npm registry records the pinned versions of
[slate 0.148.4](https://registry.npmjs.org/slate/0.148.4),
[slate-react 0.148.2](https://registry.npmjs.org/slate-react/0.148.2),
[slate-dom 0.148.3](https://registry.npmjs.org/slate-dom/0.148.3) and
[slate-history 0.148.1](https://registry.npmjs.org/slate-history/0.148.1).
The implementation follows Slate's [React setup](https://docs.slatejs.org/walkthroughs/01-installing-slate),
[mark handling](https://docs.slatejs.org/walkthroughs/04-applying-custom-formatting) and
[plain-text serialization](https://docs.slatejs.org/concepts/10-serializing).
