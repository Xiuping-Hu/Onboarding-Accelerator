import React from 'react';
import { cn } from '@/lib/utils';

type PlainTextProps = {
  as: 'span' | 'p';
  children: string;
  className?: string;
  lines: 2 | 3;
};

/** Keep the full, literal preview in the DOM and limit only the visible lines. */
export function PlainText({ as: Tag, children, className, lines }: PlainTextProps) {
  if (!children) return null;

  return (
    <Tag
      className={cn(className, 'leading-relaxed', lines === 2 ? 'line-clamp-2' : 'line-clamp-3')}
    >
      {children}
    </Tag>
  );
}
