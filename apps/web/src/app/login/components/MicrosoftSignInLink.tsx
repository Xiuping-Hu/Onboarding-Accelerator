'use client';

import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export function MicrosoftSignInLink({
  compactAfterError = false,
  returnTo,
  variant = 'default',
}: {
  compactAfterError?: boolean;
  returnTo?: string;
  variant?: 'default' | 'login';
}) {
  const href = returnTo
    ? `/api/auth/microsoft/start?returnTo=${encodeURIComponent(returnTo)}`
    : '/api/auth/microsoft/start';
  const [state, setState] = useState<'idle' | 'opening' | 'retry'>('idle');
  const opening = state === 'opening';

  useEffect(() => {
    if (!opening) return;
    const reset = (event: PageTransitionEvent) => {
      if (event.persisted) setState('idle');
    };
    // Navigation may be cancelled, or the user may return from the sign-in page.
    const timer = window.setTimeout(() => setState('retry'), 15000);
    window.addEventListener('pageshow', reset);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pageshow', reset);
    };
  }, [opening]);

  function onClick(event: React.MouseEvent<HTMLAnchorElement>) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    if (opening) {
      event.preventDefault();
      return;
    }
    setState('opening');
  }

  return (
    <>
      <Button
        asChild
        className={cn(
          'min-h-10 gap-2 no-underline hover:no-underline',
          variant === 'login' &&
            'mt-6 h-auto min-h-[68px] w-full flex-none gap-[clamp(16px,6vw,28px)] rounded-xl border-[1.5px] border-[#c5c0ff] bg-white/95 px-4.5 text-[clamp(19px,6vw,24px)] font-semibold whitespace-normal text-login-heading shadow-[0_4px_10px_rgb(73_65_220_/_15%)] hover:border-[#aaa3ff] hover:bg-white hover:text-login-heading hover:shadow-[0_6px_14px_rgb(73_65_220_/_18%)] active:border-[#8f87f3] active:bg-[#faf9ff] focus-visible:ring-[3px] focus-visible:ring-brand-accent focus-visible:ring-offset-4 scroll-my-4 forced-colors:focus-visible:[outline:2px_solid_Highlight] forced-colors:focus-visible:outline-offset-4 motion-reduce:transition-none max-[520px]:gap-[2.5vw] max-[520px]:px-2 max-[520px]:text-[clamp(16px,4.65vw,22px)] [@media_(min-width:1100px)_and_(min-height:700px)_and_(min-aspect-ratio:4/3)]:mt-[26px] [@media_(min-width:1100px)_and_(min-height:700px)_and_(min-aspect-ratio:4/3)]:h-[82px] [@media_(min-width:1100px)_and_(min-height:700px)_and_(min-aspect-ratio:4/3)]:gap-8 [@media_(min-width:1100px)_and_(min-height:700px)_and_(min-aspect-ratio:4/3)]:px-7 [@media_(min-width:1100px)_and_(min-height:700px)_and_(min-aspect-ratio:4/3)]:text-[24px]',
          compactAfterError &&
            '[@media_(min-width:1100px)_and_(min-height:700px)_and_(min-aspect-ratio:4/3)]:mt-4.5',
        )}
      >
        <a
          data-auth-variant={variant}
          href={href}
          onClick={variant === 'login' ? onClick : undefined}
          aria-describedby={variant === 'login' && compactAfterError ? 'login-error' : undefined}
          aria-busy={opening || undefined}
          aria-disabled={opening || undefined}
        >
          <MicrosoftMark large={variant === 'login'} />
          <span
            className={cn(
              variant === 'login' &&
                'relative -top-px -left-[3px] min-w-0 [overflow-wrap:anywhere] max-[520px]:left-0',
            )}
          >
            {opening
              ? 'Opening Microsoft…'
              : state === 'retry'
                ? 'Try Microsoft again'
                : 'Continue with Microsoft'}
          </span>
        </a>
      </Button>
      {variant === 'login' && (
        <span className="sr-only" role="status" aria-atomic="true">
          {opening
            ? 'Opening Microsoft sign-in…'
            : state === 'retry'
              ? 'Still on this page? Try signing in again.'
              : ''}
        </span>
      )}
    </>
  );
}

function MicrosoftMark({ large }: { large: boolean }) {
  const squareClass = cn(
    'size-2 bg-white',
    large &&
      'size-4 [@media_(min-width:1100px)_and_(min-height:700px)_and_(min-aspect-ratio:4/3)]:size-5',
  );

  return (
    <span
      className={cn('grid flex-none grid-cols-2 gap-0.5', large && 'relative left-px')}
      aria-hidden="true"
      data-slot="microsoft-mark"
    >
      <span className={cn(squareClass, large && 'bg-[#f25022]')} />
      <span className={cn(squareClass, large && 'bg-[#7fba00]')} />
      <span className={cn(squareClass, large && 'bg-[#00a4ef]')} />
      <span className={cn(squareClass, large && 'bg-[#ffb900]')} />
    </span>
  );
}
