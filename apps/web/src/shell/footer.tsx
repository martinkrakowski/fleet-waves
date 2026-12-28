"use client";

import { usePathname } from "next/navigation";
import { footerLines } from "./route-facts";

/**
 * The shell footer: the route notice lines, derived from the same route
 * table as the breadcrumb.
 */
export function Footer() {
  const lines = footerLines(usePathname());
  return (
    <footer className="footer">
      {lines.map((line) => (
        <span key={line}>{line}</span>
      ))}
    </footer>
  );
}
