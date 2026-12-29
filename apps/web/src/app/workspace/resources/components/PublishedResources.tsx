'use client';

import { SearchIcon, XIcon } from 'lucide-react';
import React, { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { searchPublishedResources, WorkspaceApiError } from '@/features/workspace/api';
import { getDisplaySourceState, type DisplaySourceLink } from '@/features/workspace/sourceLinks';
import { ResourceCard } from './ResourceCard';

export function ResourceList({ items }: { items: DisplaySourceLink[] }) {
  return (
    <ul
      aria-label="Onboarding resources"
      className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4 p-0 pb-2 max-lg:grid-cols-1"
    >
      {items.map((resource) => (
        <ResourceCard key={resource.href} resource={resource} />
      ))}
    </ul>
  );
}

type Result = {
  initial: DisplaySourceLink[];
  items: DisplaySourceLink[];
  message: string;
  pending?: boolean;
};

export function PublishedResources({ initial }: { initial: DisplaySourceLink[] }) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<Result>();
  const request = useRef<AbortController | null>(null);
  // A new workspace response can reflect a change in audience or publication.
  const current = result?.initial === initial ? result : undefined;
  useEffect(() => () => request.current?.abort(), [initial]);

  function reset(value: string) {
    request.current?.abort();
    setQuery(value);
    setResult(undefined);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = query.trim();
    if (!text || current?.pending) return;
    const controller = new AbortController();
    request.current = controller;
    setResult({ initial, items: [], message: 'Searching published resources…', pending: true });
    try {
      const sources = await searchPublishedResources(text, controller.signal);
      if (controller.signal.aborted) return;
      const display = getDisplaySourceState(sources);
      if (
        display.status === 'error' ||
        display.links.some((item) => !item.href.startsWith('/api/sources/'))
      ) {
        throw new Error('Unresolved resource');
      }
      const items = display.links;
      const message = items.length
        ? `${items.length} matching ${items.length === 1 ? 'passage' : 'passages'}`
        : 'No matching resources found. Try another term.';
      setResult({ initial, items, message });
    } catch (error) {
      if (controller.signal.aborted) return;
      const message =
        error instanceof WorkspaceApiError && error.status === 429
          ? 'Search limit reached. You can still browse the resource list.'
          : 'Could not search resources. Try again later.';
      setResult({ initial, items: [], message });
    }
  }

  return (
    <section className="grid min-w-0 gap-4">
      <form
        role="search"
        aria-label="Published resources"
        onSubmit={(event) => void submit(event)}
        className="flex min-w-0 items-center gap-2"
      >
        <div className="relative flex min-w-0 flex-1 items-center">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute left-3 size-4 text-workspace-muted"
          />
          <Input
            type="search"
            aria-label="Search published resources"
            placeholder="Search published resources"
            autoComplete="off"
            maxLength={256}
            value={query}
            onChange={(event) => reset(event.target.value)}
            className="bg-workspace-card pr-9 pl-9 [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <Button
              type="button"
              aria-label="Clear search"
              size="icon"
              variant="ghost"
              className="absolute right-0"
              onClick={() => reset('')}
            >
              <XIcon aria-hidden />
            </Button>
          )}
        </div>
        <Button disabled={!query.trim() || current?.pending} type="submit">
          Search
        </Button>
      </form>
      <p className="m-0 text-sm text-workspace-muted" role="status">
        {current?.message ??
          'Search all published resources available to you. Each search uses one assistant request.'}
      </p>
      {(!current || current.items.length > 0) && <ResourceList items={current?.items ?? initial} />}
    </section>
  );
}
