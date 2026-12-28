import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

export const badgeVariants = cva(
  'inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-medium leading-4 transition-colors',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-primary-foreground',
        secondary: 'border-transparent bg-secondary text-secondary-foreground',
        outline: 'border-border text-foreground',
        destructive: 'border-destructive/20 bg-destructive/10 text-destructive dark:bg-destructive/20 dark:text-red-300',
        success: 'border-success/20 bg-success/10 text-success dark:bg-success/20 dark:text-emerald-300',
        warning: 'border-warning/25 bg-warning/10 text-warning dark:bg-warning/20 dark:text-amber-300',
        info: 'border-primary/20 bg-primary/10 text-primary dark:bg-primary/20 dark:text-blue-300',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}
