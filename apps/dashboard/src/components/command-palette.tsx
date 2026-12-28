import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Clipboard, LogOut, Monitor, Moon, RefreshCw, Sun } from 'lucide-react';
import { toast } from 'sonner';
import { copyText } from '@/api';
import { useAuth } from '@/auth';
import { visibleNavGroups } from '@/components/navigation';
import { useTheme, type Theme } from '@/components/theme-provider';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command';
import { cn } from '@/lib/utils';

const THEME_ACTIONS: Array<{ value: Theme; label: string; icon: typeof Sun }> = [
  { value: 'light', label: 'Tema terang', icon: Sun },
  { value: 'dark', label: 'Tema gelap', icon: Moon },
  { value: 'system', label: 'Tema ikuti sistem', icon: Monitor },
];

export function CommandPalette({
  open,
  onOpenChange,
  onLogout,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLogout: () => void;
}) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { theme, setTheme } = useTheme();
  const groups = visibleNavGroups(user?.role === 'admin');

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [open, onOpenChange]);

  const run = (action: () => void) => {
    onOpenChange(false);
    action();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <Command>
          <CommandInput autoFocus placeholder="Cari halaman atau aksi…" />
          <CommandList>
            <CommandEmpty>Tidak ada hasil.</CommandEmpty>
            {groups.map((group) => (
              <CommandGroup key={group.label} heading={group.label}>
                {group.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <CommandItem
                      key={item.to}
                      value={`${group.label} ${item.label} ${item.to}`}
                      onSelect={() => run(() => navigate(item.to))}
                    >
                      <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                      {item.label}
                      <CommandShortcut className="font-mono">{item.to}</CommandShortcut>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
            <CommandSeparator />
            <CommandGroup heading="Tampilan">
              {THEME_ACTIONS.map((action) => {
                const Icon = action.icon;
                return (
                  <CommandItem
                    key={action.value}
                    value={action.label}
                    onSelect={() => run(() => setTheme(action.value))}
                  >
                    <Icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                    {action.label}
                    {theme === action.value && <Check className="ml-auto h-3.5 w-3.5 text-primary" aria-hidden="true" />}
                  </CommandItem>
                );
              })}
            </CommandGroup>
            <CommandSeparator />
            <CommandGroup heading="Aksi cepat">
              <CommandItem
                value="Salin URL halaman"
                onSelect={() =>
                  run(async () => {
                    const ok = await copyText(window.location.href);
                    if (ok) toast.success('URL halaman disalin.');
                    else toast.error('Browser menolak akses clipboard.');
                  })
                }
              >
                <Clipboard className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                Salin URL halaman
              </CommandItem>
              <CommandItem value="Muat ulang data" onSelect={() => run(() => window.location.reload())}>
                <RefreshCw className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                Muat ulang data
              </CommandItem>
              <CommandItem value="Keluar" onSelect={() => run(onLogout)}>
                <LogOut className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                Keluar
              </CommandItem>
            </CommandGroup>
          </CommandList>
        </Command>
        <div className="flex items-center justify-between border-t bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
          <span>Navigasi dengan <kbd className="rounded border bg-background px-1 font-mono">↑</kbd> <kbd className="rounded border bg-background px-1 font-mono">↓</kbd>, pilih dengan <kbd className="rounded border bg-background px-1 font-mono">Enter</kbd></span>
          <button className="font-medium hover:text-foreground" onClick={() => onOpenChange(false)}>Tutup <kbd className="rounded border bg-background px-1 font-mono">Esc</kbd></button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
