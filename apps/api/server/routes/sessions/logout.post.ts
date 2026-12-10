// POST /sessions/logout — revoke the presenting interactive session and every
// token minted for it. The security middleware has already authenticated the
// session credential; a fresh web login code is issued afterwards.
import { defineEventHandler, setResponseHeader, setResponseStatus } from "h3";
import {
  currentExchangeSession,
  dropInteractiveSession,
} from "../../wiring/session-exchange.js";
import { reissueWebLoginCode } from "../../wiring/web-login.js";

export default defineEventHandler((event) => {
  setResponseHeader(event, "cache-control", "no-store");

  const session = currentExchangeSession(event);
  if (session === null) {
    setResponseStatus(event, 403);
    return { error: "Forbidden: session logout requires the interactive session credential" };
  }

  dropInteractiveSession(session.sessionId);
  reissueWebLoginCode();
  return { ok: true, sessionId: session.sessionId };
});
