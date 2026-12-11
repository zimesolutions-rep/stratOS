export type NavIcon = "dashboard" | "leads" | "accounts" | "pipeline" | "new" | "settings" | "sources" | "scoring" | "activity" | "campaigns" | "mail";
export type NavItem = { href: string; label: string; icon: NavIcon; exact?: boolean };

export const NAV: { section: string; items: NavItem[] }[] = [
  { section: "Overview", items: [{ href: "/dashboard", label: "Dashboard", icon: "dashboard" }] },
  {
    section: "Sales",
    items: [
      { href: "/leads", label: "Leads", icon: "leads", exact: true },
      { href: "/accounts", label: "Accounts", icon: "accounts" },
      { href: "/pipeline", label: "Pipeline", icon: "pipeline" },
    ],
  },
  {
    section: "Email",
    items: [
      { href: "/campaigns", label: "Campaigns", icon: "campaigns" },
      { href: "/settings/email", label: "Mailboxes and jobs", icon: "mail" },
    ],
  },
];

/** Shown to workspace owners and admins only. */
export const ADMIN_NAV: { section: string; items: NavItem[] } = {
  section: "Workspace",
  items: [
    { href: "/settings", label: "Settings", icon: "settings", exact: true },
    { href: "/settings/sources", label: "Lead sources", icon: "sources" },
    { href: "/settings/scoring", label: "Lead scoring", icon: "scoring" },
    { href: "/settings/activity", label: "Activity log", icon: "activity" },
  ],
};
