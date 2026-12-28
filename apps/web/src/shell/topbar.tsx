"use client";

import { usePathname } from "next/navigation";
import { IconButton, Chip } from "@fleet/ui";
import { DRAWER_ID, useDrawerOpen } from "./drawer";
import Link from "next/link";
import type { OrchestratorPresenceSummary } from "../app/orchestrators/live";
import { presenceChipState } from "../app/orchestrators/orchestrator-view";
import { Countdown } from "./countdown";
import { ThemeToggle } from "./theme-toggle";
import { LogoutControl } from "./logout-control";

const ROUTES = [
  { href: "/orchestrators", label: "Orchestrators" },
  { href: "/lanes", label: "Lanes" },
  { href: "/attempt", label: "Attempt" },
  { href: "/console", label: "Console" },
  { href: "/brief", label: "Brief" },
  { href: "/knowledge", label: "Knowledge" },
];

const TONES = {
  ok: "ok",
  warn: "warn",
  muted: "neutral",
  error: "danger",
} as const;

function toggleSidebar() {
  if (window.matchMedia("(max-width: 991.98px)").matches) {
    document.body.classList.remove("sidebar-rail");
    document.body.classList.toggle("sidebar-open");
  } else {
    document.body.classList.remove("sidebar-open");
    document.body.classList.toggle("sidebar-rail");
  }
}

/**
 * The sticky application topbar: the sidebar toggle, the route breadcrumb
 * across `/lanes`, `/attempt`, `/brief` and `/knowledge`, the 15 s read
 * cadence pill, the theme toggle, and the sign-out control.
 */
export function Topbar({
  orchestratorPresence,
}: {
  orchestratorPresence?: OrchestratorPresenceSummary;
}) {
  const pathname = usePathname();
  const drawerOpen = useDrawerOpen();
  const route = ROUTES.find((candidate) => pathname?.startsWith(candidate.href));
  const chip =
    orchestratorPresence === undefined
      ? null
      : presenceChipState(orchestratorPresence, new Date().toISOString());
  const chipTone = chip === null ? null : TONES[chip.tone];
  return (
    <header className="topbar">
      <div className="topbar-left">
        <IconButton label="Toggle sidebar"
          onClick={toggleSidebar}
          ariaExpanded={drawerOpen}
          ariaControls={DRAWER_ID}
        >
          <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 6h16" />
            <path d="M4 12h16" />
            <path d="M4 18h16" />
          </svg>
        </IconButton>
        <div className="topbar-breadcrumb">
          <span>station</span>
          <span aria-hidden="true">/</span>
          <b>{route?.label ?? ROUTES[0].label}</b>
        </div>
      </div>
      <div className="topbar-right">
        {chip === null ? null : (
          <Link href="/orchestrators">
            <Chip tone={chipTone ?? "neutral"} title={chip.title} className="cadence mono">
              <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="3" />
                <path d="M12 2v4M12 18v4M2 12h4M18 12h4M4.9 4.9l2.8 2.8M16.3 16.3l2.8 2.8M19.1 4.9l-2.8 2.8M7.7 16.3l-2.8 2.8" />
              </svg>
              {chip.label}
            </Chip>
          </Link>
        )}
        <Countdown />
        <ThemeToggle />
        <LogoutControl />
      </div>
    </header>
  );
}