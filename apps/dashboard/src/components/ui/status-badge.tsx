import { Badge, type BadgeProps } from './badge';

type Variant = NonNullable<BadgeProps['variant']>;

const STATUS_VARIANT: Record<string, Variant> = {
  success: 'success',
  active: 'success',
  enabled: 'success',
  closed: 'success',
  connected: 'success',
  accepted: 'success',
  running: 'info',
  pending: 'info',
  routing: 'info',
  streaming: 'info',
  upstream_responding: 'info',
  starting: 'info',
  cancelled: 'warning',
  half_open: 'warning',
  cooling: 'warning',
  expired: 'warning',
  error: 'destructive',
  stream_interrupted: 'destructive',
  revoked: 'destructive',
  disabled: 'secondary',
  open: 'destructive',
  skipped: 'secondary',
};

export function statusVariant(status: string): Variant {
  return STATUS_VARIANT[status] ?? 'secondary';
}

export function StatusBadge({
  status,
  className,
  label,
}: {
  status: string;
  className?: string;
  label?: string;
}) {
  return (
    <Badge variant={statusVariant(status)} className={className}>
      {label ?? status.replaceAll('_', ' ')}
    </Badge>
  );
}
