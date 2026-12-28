import type { ReactNode } from 'react';
import { AlertTriangle, Info, Loader2 } from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from './dialog';
import { cn } from '@/lib/utils';

export * from './button';
export * from './badge';
export * from './card';
export * from './input';
export * from './dialog';
export * from './sheet';
export * from './dropdown-menu';
export * from './tabs';
export * from './table';
export * from './skeleton';
export * from './tooltip';
export * from './switch';
export * from './separator';
export * from './command';
export * from './sonner';
export * from './status-badge';
export * from './states';

// ---------------------------------------------------------------------------
// Compatibility wrappers used by pages that have not been reworked yet.
// They now render with the same design tokens as the new components.
// ---------------------------------------------------------------------------

export function Modal({
  title,
  onClose,
  children,
  wide = false,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className={wide ? 'max-w-3xl' : 'max-w-lg'}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export function ErrorBanner({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return (
    <div role="alert" className="mb-4 flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{error}</span>
    </div>
  );
}

export function Notice({ children, tone = 'green' }: { children: ReactNode; tone?: 'green' | 'amber' | 'blue' }) {
  const toneClass =
    tone === 'green'
      ? 'border-success/30 bg-success/5 text-success'
      : tone === 'amber'
        ? 'border-warning/30 bg-warning/5 text-warning'
        : 'border-primary/30 bg-primary/5 text-primary';
  return (
    <div className={cn('mb-4 flex items-start gap-2 rounded-md border px-3 py-2.5 text-sm', toneClass)}>
      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}

export function Spinner({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground" role="status">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
      {label}
    </div>
  );
}

export function Checkbox({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
      <input
        type="checkbox"
        className="h-4 w-4 rounded border-input accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}
