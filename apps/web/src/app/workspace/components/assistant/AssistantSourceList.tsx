import React, { type RefObject } from 'react';
import { PlainText } from '@/components/ui/plain-text';
import type { DisplaySourceLink } from '@/features/workspace/sourceLinks';

export function AssistantSourceList({
  firstLinkRef,
  lastLinkRef,
  links,
  onSelect,
}: {
  firstLinkRef: RefObject<HTMLAnchorElement | null>;
  lastLinkRef: RefObject<HTMLAnchorElement | null>;
  links: DisplaySourceLink[];
  onSelect: () => void;
}) {
  return (
    <ul className="mt-2 min-h-0 max-h-72 min-w-0 list-none overflow-y-auto overscroll-contain p-0 [scrollbar-width:thin] [@media(max-height:240px)]:mt-0">
      {links.map((source, index) => (
        <li className="border-t border-workspace-border first:border-t-0" key={source.href}>
          <a
            className="grid grid-cols-[minmax(0,1fr)] gap-0.5 rounded-lg px-2 py-2.5 text-inherit no-underline [overflow-wrap:anywhere] hover:bg-workspace-assistant-soft focus-visible:bg-workspace-assistant-soft focus-visible:[outline:2px_solid_var(--ring)] focus-visible:-outline-offset-2 forced-colors:focus-visible:[outline:2px_solid_Highlight]"
            href={source.href}
            onClick={onSelect}
            ref={(element) => {
              if (index === 0) firstLinkRef.current = element;
              if (index === links.length - 1) lastLinkRef.current = element;
            }}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span className="text-[11px] leading-4 font-semibold text-brand-accent">
              {source.label}
            </span>
            <strong className="text-[13px] leading-5">{source.title}</strong>
            <PlainText as="span" className="text-xs text-slate-600" lines={2}>
              {source.excerpt}
            </PlainText>
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
