// Setup-mode path gate (onboarding settings UI plan, U3, third part). In setup
// mode only the settings pages and the static asset prefix are served; every
// other path answers 404. Middleware runs with its own global state, so it
// decides from the environment switch alone and imports nothing from `lib/setup`.
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

function allowedInSetupMode(pathname: string): boolean {
  return (
    pathname === "/settings" ||
    pathname.startsWith("/settings/") ||
    pathname.startsWith("/_next/static/")
  );
}

export function middleware(request: NextRequest): NextResponse {
  if (process.env.FLEET_SETUP_MODE !== "1") {
    return NextResponse.next();
  }
  if (allowedInSetupMode(request.nextUrl.pathname)) {
    return NextResponse.next();
  }
  return new NextResponse(null, { status: 404 });
}
