import {
  FlaskConical,
  KeyRound,
  LayoutDashboard,
  ScrollText,
  Server,
  Settings2,
  UsersRound,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
  adminOnly?: boolean;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Pantau',
    items: [
      { to: '/', label: 'Overview', icon: LayoutDashboard, end: true },
      { to: '/logs', label: 'Logs', icon: ScrollText },
    ],
  },
  {
    label: 'Routing',
    items: [
      { to: '/providers', label: 'Upstreams', icon: Server },
      { to: '/aliases', label: 'Models & Aliases', icon: Waypoints },
      { to: '/playground', label: 'Playground', icon: FlaskConical },
    ],
  },
  {
    label: 'Akses',
    items: [
      { to: '/keys', label: 'API Keys', icon: KeyRound },
      { to: '/users', label: 'Users', icon: UsersRound, adminOnly: true },
    ],
  },
  {
    label: 'Sistem',
    items: [{ to: '/settings', label: 'Settings', icon: Settings2, adminOnly: true }],
  },
];

export function visibleNavGroups(isAdmin: boolean): NavGroup[] {
  return NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => !item.adminOnly || isAdmin),
  })).filter((group) => group.items.length > 0);
}

export function findNavItem(pathname: string, isAdmin: boolean): { item: NavItem; group: string } | null {
  const groups = visibleNavGroups(isAdmin);
  for (const group of groups) {
    for (const item of group.items) {
      if (item.to === '/' ? pathname === '/' : pathname === item.to || pathname.startsWith(`${item.to}/`)) {
        return { item, group: group.label };
      }
    }
  }
  return null;
}
