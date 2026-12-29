import React, { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import type { KnowledgeSource } from '@onboarding/shared';
import { LinkIcon } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import { getDisplaySourceState, type DisplaySourceLink } from '@/features/workspace/sourceLinks';
import { AssistantSourceList } from './AssistantSourceList';

export function AssistantSourcesPopover({
  inline = false,
  sources,
  unavailable = false,
}: {
  inline?: boolean;
  sources: KnowledgeSource[];
  unavailable?: boolean;
}) {
  const state = unavailable ? null : getDisplaySourceState(sources);
  if (state?.status === 'empty') return null;
  if (!state || state.status === 'error') {
    const ErrorWrapper = inline ? 'span' : 'div';
    return (
      <ErrorWrapper
        className={
          inline
            ? 'ml-1 text-xs font-semibold text-red-700'
            : 'mt-2 text-xs font-semibold text-red-700'
        }
        role="status"
      >
        Sources are temporarily unavailable.
      </ErrorWrapper>
    );
  }

  // An unavailable or replaced set must not inherit a previous disclosure.
  return (
    <AvailableSources
      key={JSON.stringify(state.links.map((link) => [link.id, link.href]))}
      inline={inline}
      links={state.links}
    />
  );
}

function AvailableSources({ inline, links }: { inline: boolean; links: DisplaySourceLink[] }) {
  const [open, setOpen] = useState(false);
  const headingId = useId();
  const contentId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const firstLinkRef = useRef<HTMLAnchorElement>(null);
  const lastLinkRef = useRef<HTMLAnchorElement>(null);
  const focusAfterCloseRef = useRef<HTMLElement | null>(null);
  const detachedRef = useRef(false);

  useEffect(() => {
    const trigger = triggerRef.current;
    if (!open || !trigger || typeof IntersectionObserver === 'undefined') return;
    detachedRef.current = false;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry || entry.isIntersecting) return;
      detachedRef.current = true;
      setOpen(false);
    });
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [open]);

  const count = links.length;
  const sourceLabel = `${count} source${count === 1 ? '' : 's'}`;
  const placementLabel = inline ? 'for the preceding content' : 'for this response';
  const Wrapper = inline ? 'span' : 'div';

  return (
    <Wrapper
      className={
        inline ? 'relative mx-1 inline-flex align-middle' : 'mt-2 inline-flex items-center'
      }
    >
      <Popover onOpenChange={setOpen} open={open}>
        <PopoverTrigger asChild>
          <Button
            aria-controls={contentId}
            aria-expanded={open}
            aria-label={`${open ? 'Hide' : 'Show'} ${sourceLabel} ${placementLabel}`}
            className="relative size-[34px] scroll-my-2 rounded-full text-workspace-assistant hover:bg-workspace-assistant-soft aria-expanded:bg-workspace-assistant-soft forced-colors:focus-visible:[outline:2px_solid_Highlight]"
            ref={triggerRef}
            size="icon"
            type="button"
            variant="ghost"
          >
            <LinkIcon aria-hidden="true" className="size-4 -translate-x-0.5 translate-y-0.5" />
            <span
              aria-hidden="true"
              className="absolute top-0 right-0 grid min-w-4 place-items-center rounded-full border border-white bg-indigo-700 px-1 text-[9px] leading-3.5 font-bold text-white"
            >
              {count}
            </span>
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          aria-labelledby={headingId}
          className="z-50 flex max-h-[var(--radix-popover-content-available-height)] w-[min(320px,calc(100vw-24px))] max-w-[var(--radix-popover-content-available-width)] flex-col overflow-hidden rounded-xl border border-workspace-border bg-white p-3 text-workspace-heading shadow-xl motion-reduce:animate-none! [@media(max-height:240px)]:p-1"
          collisionPadding={12}
          id={contentId}
          onCloseAutoFocus={(event: Event) => {
            if (detachedRef.current) {
              // Restoring an off-screen trigger would undo the user's scroll.
              event.preventDefault();
              return;
            }
            const focusTarget = focusAfterCloseRef.current;
            if (!focusTarget) return;
            event.preventDefault();
            focusAfterCloseRef.current = null;
            focusTarget.focus();
          }}
          onKeyDown={(event) =>
            handlePopoverTab(
              event,
              triggerRef.current,
              firstLinkRef.current,
              lastLinkRef.current,
              (target) => {
                focusAfterCloseRef.current = target;
                setOpen(false);
              },
            )
          }
          onOpenAutoFocus={(event: Event) => {
            event.preventDefault();
            firstLinkRef.current?.focus({ preventScroll: true });
          }}
          side="top"
        >
          <h3
            className="m-0 flex-none text-sm font-bold [@media(max-height:240px)]:sr-only"
            id={headingId}
          >
            {inline ? 'Sources for this reference' : 'Sources for this response'}
          </h3>
          <AssistantSourceList
            firstLinkRef={firstLinkRef}
            lastLinkRef={lastLinkRef}
            links={links}
            onSelect={() => setOpen(false)}
          />
        </PopoverContent>
      </Popover>
    </Wrapper>
  );
}

function handlePopoverTab(
  event: KeyboardEvent,
  trigger: HTMLElement | null,
  firstLink: HTMLElement | null,
  lastLink: HTMLElement | null,
  closeAndFocus: (target: HTMLElement) => void,
): void {
  if (event.key !== 'Tab' || !trigger) return;

  if (event.shiftKey && event.target === firstLink) {
    event.preventDefault();
    closeAndFocus(trigger);
    return;
  }

  if (!event.shiftKey && event.target === lastLink) {
    event.preventDefault();
    closeAndFocus(getNextFocusableElement(trigger, event.currentTarget) ?? trigger);
  }
}

function getNextFocusableElement(current: HTMLElement, popover: Element): HTMLElement | null {
  const candidates = current.ownerDocument.querySelectorAll<HTMLElement>(
    'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]',
  );
  for (const element of candidates) {
    if (!(current.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    if (
      popover.contains(element) ||
      element.tabIndex < 0 ||
      element.matches(':disabled, input[type="hidden"]')
    )
      continue;
    if (element.closest('[hidden], [inert], [aria-hidden="true"], [data-radix-focus-guard]'))
      continue;
    if (isVisible(element)) return element;
  }
  return null;
}

function isVisible(element: HTMLElement): boolean {
  for (let parent: HTMLElement | null = element; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}
