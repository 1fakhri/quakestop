// Console screens (build/design-direction.md, layout 1-6). `ready: false` screens are not built yet
// (Tasks 11+) and are not shown, so nothing in the rail leads nowhere.
export interface NavItem {
  key: string;
  href: string;
  label: string;
  shortcut: string;
  ready: boolean;
}

export const NAV: NavItem[] = [
  { key: "line", href: "/line", label: "Line", shortcut: "1", ready: true },
  { key: "timing", href: "/timing", label: "Timing", shortcut: "2", ready: true },
  { key: "settings", href: "/settings", label: "Settings", shortcut: "3", ready: false },
  { key: "validation", href: "/validation", label: "Validation", shortcut: "4", ready: false },
  { key: "events", href: "/events", label: "Event review", shortcut: "5", ready: false },
  { key: "processes", href: "/processes", label: "Processes & drills", shortcut: "6", ready: false },
];
