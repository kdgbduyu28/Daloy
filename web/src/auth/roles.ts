import type { Role } from "../api/types";

export const STAFF: Role[] = ["admin", "engineer", "support"];
export const ENGINEERS: Role[] = ["admin", "engineer"];
export const ADMINS: Role[] = ["admin"];
export const EVERYONE: Role[] = ["admin", "engineer", "support", "client"];

export interface NavItem {
  to: string;
  label: string;
  roles: Role[];
}

/** Navigation by role. App.tsx guards the routes with the same role lists (and the API enforces them). */
export const NAV: NavItem[] = [
  { to: "/", label: "Overview", roles: STAFF },
  { to: "/orders", label: "Orders", roles: EVERYONE },
  { to: "/stock", label: "Stock", roles: EVERYONE },
  { to: "/dead-letters", label: "Dead letters", roles: STAFF },
  { to: "/alerts", label: "Alerts", roles: STAFF },
  { to: "/connections", label: "Connections", roles: STAFF },
  { to: "/mappings", label: "Mappings", roles: STAFF },
  { to: "/chaos", label: "Chaos", roles: STAFF },
  { to: "/webhooks", label: "Webhooks", roles: EVERYONE },
  { to: "/api-keys", label: "API keys", roles: ADMINS },
  { to: "/audit", label: "Audit", roles: ENGINEERS },
  { to: "/users", label: "Users", roles: ADMINS },
];

export const can = (role: Role | undefined, roles: Role[]) => !!role && roles.includes(role);

/** Where a role lands after signing in. */
export const homeFor = (role: Role) => (role === "client" ? "/orders" : "/");
