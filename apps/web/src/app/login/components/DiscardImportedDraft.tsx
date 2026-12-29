'use client';

import { useLayoutEffect } from 'react';
import { clearDraftFragment } from '@/features/workspace/importedDraft';

export function DiscardImportedDraft() {
  useLayoutEffect(() => {
    // A redirect without a fragment can inherit the previous page's fragment.
    function discard() {
      if (window.location.pathname === '/login' || window.location.pathname === '/login/') {
        clearDraftFragment();
      }
    }
    discard();
    window.addEventListener('hashchange', discard);
    window.addEventListener('pageshow', discard);
    return () => {
      window.removeEventListener('hashchange', discard);
      window.removeEventListener('pageshow', discard);
    };
  }, []);
  return null;
}
