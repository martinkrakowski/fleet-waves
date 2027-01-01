/**
 * The single table of station routes the shell derives its facts from: the
 * topbar breadcrumb name and the footer notice lines both read it.
 */
export type RouteFact = {
  href: string;
  label: string;
  sample: boolean;
};

export const ROUTES: readonly RouteFact[] = [
  { href: "/orchestrators", label: "Orchestrators", sample: false },
  { href: "/lanes", label: "Lanes", sample: false },
  { href: "/projects", label: "Projects", sample: false },
  { href: "/progress", label: "Progress", sample: false },
  { href: "/board", label: "Board", sample: false },
  { href: "/attempt", label: "Attempt", sample: false },
  { href: "/todo", label: "To-do", sample: false },
  { href: "/questions", label: "Questions", sample: false },
  { href: "/conductor", label: "Conductor", sample: false },
  { href: "/console", label: "Console", sample: false },
  { href: "/seats", label: "Seats", sample: false },
  { href: "/tokens", label: "Tokens", sample: false },
  { href: "/brief", label: "Brief", sample: false },
  { href: "/knowledge", label: "Knowledge", sample: true },
  { href: "/settings", label: "Settings", sample: false },
  { href: "/session", label: "Session", sample: false },
  { href: "/work-order", label: "Work order", sample: false },
];

const FALLBACK_ROUTE: RouteFact = { href: "", label: "Page", sample: false };

/**
 * The route a pathname belongs to: the entry whose `href` equals the path or
 * is followed in it by `/`; anything else is the unnamed page fallback.
 */
export function routeFor(pathname: string | null): RouteFact {
  if (typeof pathname !== "string") return FALLBACK_ROUTE;
  return (
    ROUTES.find(
      (candidate) =>
        pathname === candidate.href || pathname.startsWith(candidate.href + "/"),
    ) ?? FALLBACK_ROUTE
  );
}

/**
 * The footer notice lines for a route: sample routes say so, every other
 * route says the page reads the API when configured.
 */
export function footerLines(pathname: string | null): readonly string[] {
  return routeFor(pathname).sample
    ? ["sample data", "clocks run in the browser"]
    : ["reads the API when configured", "clocks run in the browser"];
}
