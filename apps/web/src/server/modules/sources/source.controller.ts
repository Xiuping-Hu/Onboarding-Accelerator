import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SourceProvenance } from '@onboarding/shared';
import { AppError } from '../../core/errors/appError';
import type { Controller } from '../../core/http/controller';
import { requireControllerUser } from '../../core/http/controller';
import { httpResult } from '../../core/http/httpResult';
import { parseParams } from '../../core/http/requestParsers';
import { safeHttpHref, type SourceLinkService } from '../../sourceLinkService';

const SourceParamsSchema = z.object({ sourceId: z.string().min(1) });

// A history restoration may reuse the live document even with HTTP caching disabled.
// Keep this script independent of the source and allow only its exact bytes in the CSP.
const previewLifecycle = `window.addEventListener('pagehide', () => {
  document.body.replaceChildren();
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});`;
const lifecycleHash = createHash('sha256').update(previewLifecycle).digest('base64');

export function createSourceController(service: SourceLinkService) {
  const open: Controller = async (context) => {
    const user = requireControllerUser(context);
    const { sourceId } = parseParams(context.params, SourceParamsSchema);
    const query = context.request.nextUrl.searchParams;
    const source = await service.resolveSource(sourceId, user.id, {
      sourceVersionId: readLocator(query, 'version'),
      sectionKey: readLocator(query, 'section'),
    });
    if (!source) throw AppError.notFound('Source is unavailable');

    return httpResult.text(renderSourcePreview(source), 200, {
      'cache-control': 'private, no-store',
      'content-security-policy': `default-src 'none'; script-src 'sha256-${lifecycleHash}'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
      'content-type': 'text/html; charset=utf-8',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
  };

  return { open };
}

function readLocator(query: URLSearchParams, key: string): string | undefined {
  const values = query.getAll(key);
  if (values.length > 1 || (values.length && !values[0]?.trim())) {
    throw AppError.notFound('Source is unavailable');
  }
  return values[0];
}

function renderSourcePreview(source: SourceProvenance): string {
  const { title, excerpt, metadata } = source;
  const section = metadata?.section;
  const externalHref = safeHttpHref(source.uri);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Source preview | Onboarding Accelerator</title>
    <script>${previewLifecycle}</script>
    <style>
      body { margin: 0; background: #f5f7fb; color: #1d2939; font: 16px/1.6 system-ui, sans-serif; }
      main { box-sizing: border-box; overflow-wrap: anywhere; width: min(720px, calc(100% - 32px)); margin: 48px auto; border: 1px solid #d8e0eb;
        border-radius: 14px; padding: 24px; background: #fff; box-shadow: 0 12px 32px rgb(15 23 42 / 10%); }
      h1 { margin: 0; font-size: 1.7rem; line-height: 1.3; }
      h2 { margin: 12px 0; font-size: 1.1rem; }
      p { white-space: pre-wrap; }
      a { color: #164da0; font-weight: 600; }
    </style>
  </head>
  <body>
    <main>
      <p><strong>Source preview</strong></p>
      <h1>${escapeHtml(title)}</h1>
      ${typeof section === 'string' && section && section !== title ? `<h2>${escapeHtml(section)}</h2>` : ''}
      <p>${escapeHtml(excerpt)}</p>
      ${externalHref ? `<a href="${escapeHtml(externalHref)}" target="_blank" rel="noopener noreferrer">Open original document</a>` : ''}
    </main>
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ??
      character,
  );
}
