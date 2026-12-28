import { useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import {
  ChevronDown,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  X,
} from 'lucide-react';
import { api } from '@/api';
import { useAuth } from '@/auth';
import { CommandPalette } from '@/components/command-palette';
import { findNavItem, visibleNavGroups } from '@/components/navigation';
import { ThemeToggle } from '@/components/theme-toggle';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const SIDEBAR_STORAGE_KEY = 'kyoo-sidebar-collapsed';
const APP_VERSION = '0.1.0';

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function initials(email: string | undefined): string {
  if (!email) return '?';
  return email.slice(0, 2).toUpperCase();
}

export function PageHeader({
  title,
  description,
  actions,
  eyebrow,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  eyebrow?: string;
}) {
  return (
    <div className="mb-4 flex flex-col gap-3 border-b border-border pb-4 lg:flex-row lg:items-end lg:justify-between">
      <div className="min-w-0">
        {eyebrow && <div className="mb-0.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{eyebrow}</div>}
        <h1 className="text-lg font-semibold tracking-tight text-foreground sm:text-xl">{title}</h1>
        {description && <div className="mt-1 max-w-2xl text-xs leading-relaxed text-muted-foreground sm:text-sm">{description}</div>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2 lg:justify-end">{actions}</div>}
    </div>
  );
}

export function Layout() {
  const { user, setUser, refresh } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const isAdmin = user?.role === 'admin';
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [isDesktop, setIsDesktop] = useState(() => window.matchMedia('(min-width: 1024px)').matches);

  const groups = visibleNavGroups(isAdmin);
  const current = findNavItem(location.pathname, isAdmin);
  const sidebarCollapsed = collapsed && isDesktop;

  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)');
    const handler = () => {
      setIsDesktop(media.matches);
      if (media.matches) setMobileOpen(false);
    };
    media.addEventListener('change', handler);
    return () => media.removeEventListener('change', handler);
  }, []);

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    document.body.style.overflow = mobileOpen && !isDesktop ? 'hidden' : '';
    return () => {
      document.body.style.overflow = '';
    };
  }, [mobileOpen, isDesktop]);

  function toggleCollapsed() {
    setCollapsed((previous) => {
      const next = !previous;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // Clear local auth state even if the session was already gone.
    }
    setUser(null);
    await refresh();
    navigate('/login', { replace: true });
  }

  const renderSidebarContents = () => (
    <>
      <div className={cn('flex h-12 shrink-0 items-center gap-2 border-b border-sidebar-border px-3', sidebarCollapsed && 'justify-center px-0')}>
        <Link
          to="/"
          className="flex min-w-0 items-center gap-2 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="KyooRouter — ke Overview"
          onClick={() => setMobileOpen(false)}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary text-xs font-bold text-primary-foreground">K</span>
          {!sidebarCollapsed && (
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="truncate text-sm font-semibold tracking-tight text-foreground">KyooRouter</span>
              <span className="font-mono text-[10px] text-muted-foreground">v{APP_VERSION}</span>
            </span>
          )}
        </Link>
        {!isDesktop && (
          <Button variant="ghost" size="icon-sm" className="ml-auto" onClick={() => setMobileOpen(false)} aria-label="Tutup navigasi">
            <X className="h-4 w-4" />
          </Button>
        )}
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto py-2" aria-label="Navigasi utama">
        {groups.map((group, groupIndex) => (
          <div key={group.label} className={cn(groupIndex > 0 && 'mt-3')}>
            {sidebarCollapsed ? (
              groupIndex > 0 && <div className="mx-auto mb-3 h-px w-6 bg-sidebar-border" aria-hidden="true" />
            ) : (
              <div className="px-3 pb-1 pt-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">{group.label}</div>
            )}
            <div className="space-y-0.5 px-2">
              {group.items.map((item) => {
                const Icon = item.icon;
                const link = (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    onClick={() => setMobileOpen(false)}
                    aria-label={sidebarCollapsed ? item.label : undefined}
                    className={({ isActive }) =>
                      cn(
                        'relative flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        isActive
                          ? 'bg-sidebar-accent text-foreground before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-r before:bg-primary'
                          : 'text-sidebar-foreground hover:bg-sidebar-accent/70 hover:text-foreground',
                        sidebarCollapsed && 'justify-center px-0',
                      )
                    }
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                  </NavLink>
                );
                if (!sidebarCollapsed) return link;
                return (
                  <Tooltip key={item.to}>
                    <TooltipTrigger asChild>{link}</TooltipTrigger>
                    <TooltipContent side="right">{item.label}</TooltipContent>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
      <div className={cn('shrink-0 border-t border-sidebar-border p-2', sidebarCollapsed && 'flex justify-center')}>
        {isDesktop ? (
          <Button
            variant="ghost"
            size="sm"
            className={cn('w-full justify-start gap-2 text-xs text-muted-foreground', sidebarCollapsed && 'w-8 justify-center px-0')}
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Lebarkan sidebar' : 'Ciutkan sidebar'}
            aria-pressed={collapsed}
          >
            {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
            {!sidebarCollapsed && 'Ciutkan sidebar'}
          </Button>
        ) : (
          <Button variant="ghost" size="sm" className="w-full justify-start gap-2 text-xs text-muted-foreground" onClick={() => setMobileOpen(false)}>
            <X className="h-4 w-4" />
            Tutup navigasi
          </Button>
        )}
      </div>
    </>
  );

  return (
    <TooltipProvider delayDuration={180}>
      <a
        href="#main-content"
        className="sr-only z-[100] rounded-md bg-background px-3 py-2 text-sm font-medium text-foreground shadow-panel focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:outline-none focus:ring-2 focus:ring-ring"
      >
        Lewati ke konten
      </a>

      {mobileOpen && !isDesktop && (
        <div
          className="fixed inset-0 z-30 bg-black/50"
          onClick={() => setMobileOpen(false)}
          aria-hidden="true"
        />
      )}

      <aside
        id="app-sidebar"
        aria-label="Sidebar aplikasi"
        className={cn(
          'fixed inset-y-0 left-0 z-40 flex w-60 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width,transform] duration-150 lg:translate-x-0',
          mobileOpen ? 'translate-x-0 shadow-panel' : '-translate-x-full',
          collapsed ? 'lg:w-14' : 'lg:w-60',
        )}
      >
        {(isDesktop || mobileOpen) && renderSidebarContents()}
      </aside>

      <div className={cn('flex min-h-screen min-w-0 flex-col transition-[padding] duration-150', collapsed ? 'lg:pl-14' : 'lg:pl-60')}>
        <header className="sticky top-0 z-20 flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background px-3 lg:px-4">
          <Button
            variant="ghost"
            size="icon-sm"
            className="lg:hidden"
            onClick={() => setMobileOpen(true)}
            aria-label="Buka navigasi"
            aria-controls="app-sidebar"
            aria-expanded={mobileOpen}
          >
            <Menu className="h-4 w-4" />
          </Button>
          <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground" aria-label="Lokasi halaman">
            <span>{current?.group ?? 'KyooRouter'}</span>
            <span className="mx-1.5 text-border" aria-hidden="true">/</span>
            <span className="font-medium text-foreground">{current?.item.label ?? 'Overview'}</span>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="hidden h-8 w-56 justify-between gap-2 px-2.5 text-xs font-normal text-muted-foreground md:inline-flex xl:w-64"
            onClick={() => setCommandOpen(true)}
            aria-label="Buka command palette"
          >
            <span className="flex items-center gap-2">
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
              Cari atau lompat ke…
            </span>
            <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">⌘K</kbd>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="md:hidden"
            onClick={() => setCommandOpen(true)}
            aria-label="Buka command palette"
          >
            <Search className="h-4 w-4" />
          </Button>
          <ThemeToggle />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="gap-1.5 px-1.5" aria-label={`Menu akun ${user?.email ?? ''}`}>
                <span className="flex h-6 w-6 items-center justify-center rounded-md bg-primary text-[10px] font-bold text-primary-foreground" aria-hidden="true">
                  {initials(user?.email)}
                </span>
                <span className="hidden max-w-[180px] truncate text-xs font-medium text-foreground lg:inline">{user?.email}</span>
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuLabel className="font-normal">
                <div className="truncate text-xs font-medium text-foreground">{user?.email}</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">Peran: {user?.role}</div>
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setCommandOpen(true)}>
                <Search className="h-4 w-4" />
                Command palette
                <span className="ml-auto font-mono text-[10px] text-muted-foreground">⌘K</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => void logout()}>
                <LogOut className="h-4 w-4" />
                Keluar
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </header>

        <main id="main-content" tabIndex={-1} className="min-w-0 flex-1 px-3 py-4 focus:outline-none md:px-6 md:py-5">
          <Outlet />
        </main>
      </div>

      <CommandPalette open={commandOpen} onOpenChange={setCommandOpen} onLogout={() => void logout()} />
    </TooltipProvider>
  );
}
