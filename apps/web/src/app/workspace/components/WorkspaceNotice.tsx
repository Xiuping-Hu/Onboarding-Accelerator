import React, { type ReactNode } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { cn } from '@/lib/utils';

export function WorkspaceNotice({
  children,
  kind = 'status',
  message,
}: {
  children?: ReactNode;
  kind?: 'status' | 'error' | 'update';
  message: string;
}) {
  return (
    <Alert
      className={cn(
        'mb-5 min-w-0 [overflow-wrap:anywhere]',
        kind === 'error' && 'flex flex-wrap items-center justify-between gap-4',
        kind === 'update' &&
          'grid grid-cols-[minmax(0,1fr)] gap-3 border-indigo-200 bg-workspace-assistant-soft text-workspace-heading',
      )}
      variant={kind === 'error' ? 'destructive' : 'default'}
    >
      {/* Actions and their errors must not re-announce the original message. */}
      <AlertDescription
        aria-atomic="true"
        className={cn(
          'min-w-0',
          kind === 'error' && 'flex-[1_1_10rem]',
          kind === 'update' && 'leading-relaxed',
        )}
        role={kind === 'error' ? 'alert' : 'status'}
      >
        {message}
      </AlertDescription>
      {children}
    </Alert>
  );
}
