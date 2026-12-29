# Read-only OpenUI Lang answers

OA 252 did not identify a vendor or a protocol version. This optional adapter selects the
public [OpenUI Lang specification](https://www.openui.com/docs/openui-lang/specification)
and the [framework-independent parser](https://www.openui.com/docs/api-reference).
It pins [`@openuidev/lang-core` 1.4.2](https://www.npmjs.com/package/@openuidev/lang-core/v/1.4.2)
from the [official npm registry](https://registry.npmjs.org/@openuidev/lang-core/1.4.2).
The private package and its lockfile live here. The web app, transport and deployment
entry points remain independent.

## Install and verify

Run from `integrations/openui` in a fresh PowerShell session with Node 24 and npm. The
first install needs the official registry unless the local cache is already populated.
The independent install skips lifecycle scripts, including package installation telemetry.

```powershell
$here = (Get-Location).Path
$config = Join-Path $here '.npm-isolated'
[void][System.IO.Directory]::CreateDirectory($config)
$env:NPM_CONFIG_USERCONFIG = Join-Path $config 'empty-user.npmrc'
$env:NPM_CONFIG_GLOBALCONFIG = Join-Path $config 'empty-global.npmrc'
foreach ($file in @($env:NPM_CONFIG_USERCONFIG, $env:NPM_CONFIG_GLOBALCONFIG)) {
  if (!(Test-Path -LiteralPath $file)) { [void](New-Item -ItemType File -Path $file) }
  if ((Get-Item -LiteralPath $file).Length -ne 0) { throw 'Use empty local npm files' }
}
$env:NPM_CONFIG_CACHE = Join-Path $config 'cache'
$env:NPM_CONFIG_UPDATE_NOTIFIER = 'false'
$env:OPENUI_TELEMETRY_DISABLED = '1'
$flags = @('--registry=https://registry.npmjs.org/', '--workspaces=false', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', $here)
npm.cmd ci @flags
npm.cmd test @flags --offline
node demo.mjs
```

With a warm cache, `npm.cmd ci @flags --offline` also works. The test command builds
`dist/index.js` and runs the focused tests plus the executable example using synthetic
inputs. No model, application server, account or database is needed. The example checks
both the cited answer and the replacement after access is withdrawn.

```text
root = OAAnswer([OAParagraph("Select Access.", [OACitation(1, "Example handbook")])])
root = OAAnswer([OAParagraph("Answer unavailable.", [])])
```

## Integrate

Build in this checkout so esbuild can include the existing
[SDK matcher](../../docs/assistant-components.md). A host can copy the generated
`dist/index.js` as a standalone ES module. Use a dedicated display container such as
an `article`. Supply only the currently authorized result from the host's normal
[Ask or chat path](../../docs/assistant-sdk.md).

```js
import { renderOpenUIAnswer, toOpenUIAnswer } from './dist/index.js';

export function showAsk(target, response) {
  renderOpenUIAnswer(target, { kind: 'ask', response });
}

export function showChat(target, message) {
  renderOpenUIAnswer(target, { kind: 'chat', message });
}

export function inspectChat(message) {
  const { program, paragraphs, unavailable } = toOpenUIAnswer({ kind: 'chat', message });
  return { program, paragraphs, unavailable };
}
```

Pass `result.message` for a saved assistant reply. On recovery or redaction, reselect
the same message from the replacement session before displaying it. Passing no message
replaces the previous answer with the fixed unavailable text. Clear the container on
logout or session change. The returned object contains authorized display text, so
discard stale copies and keep it out of logs and shared caches.

## Supported subset and boundaries

- The SDK checks the answer, source bindings and authorization indicators. Authorization
  remains the host's responsibility. Unknown input kinds, user messages, withdrawn
  evidence and inconsistent citations produce the same fixed fallback.
- `answerSchema` describes three local components. `OAAnswer` contains paragraphs,
  `OAParagraph` carries text and citations, and `OACitation` carries a one-based source
  number and title. Repeated citations keep their source number. A legacy chat without
  paragraph bindings shows a single aggregate list. Identifiers, links, excerpts,
  metadata, usage, suggestions and tool fields are excluded.
- The adapter emits one statement from fixed syntax and escaped string literals. It
  finalizes a fresh official `createStreamingParser(answerSchema, 'OAAnswer')` with
  `.set(program, true)`. It verifies static nodes and exact text and citation order,
  rejecting parse errors, extra statements, state, queries and mutations. It never
  accepts an arbitrary program or starts the OpenUI action or tool runtime.
- The DOM helper creates only `p` and `cite` nodes with `textContent`. Markdown, HTML,
  URLs and action-like text remain inert. Keep the same rule in custom host views.
  Do not insert the program as HTML or execute it as JavaScript.
- Limits are 16,384 UTF-16 code units of answer text, 64 segments, 32 sources, 64
  citation occurrences, 256 units per title and 512 per source ID. An over-limit value,
  invalid Unicode surrogate, bidi override or unsupported control character causes the
  fixed fallback. Tab and line breaks are supported.
