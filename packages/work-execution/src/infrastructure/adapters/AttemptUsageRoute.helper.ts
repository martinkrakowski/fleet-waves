// KF-15b: the one route rule for the usage read, shared by the CLI and the API.
/**
 * The usage read asks the opencode server that ran the attempt's session
 * (`ocm-run --usage`) over the route a review of the same attempt dials: the
 * installation host's alias, port and auth file, or the legacy environment
 * route. A route that cannot be built refuses, which the adapter reports as
 * `unavailable` without running anything.
 */

import type { AttemptRecord } from '../../domain/execution-records.js';
import type { AttemptReviewLocator } from './AttemptReviewLocator.helper.js';
import type { UsageRoute, UsageRouteRefusal } from './OpencodeApiUsageAdapter.adapter.js';

/**
 * KF-15b: the ocm-run route for one attempt's recorded session, built from the
 * review locator's own route rule. One copy of the rule serves every caller.
 */
export function usageRouteForAttempt(
  locator: Pick<AttemptReviewLocator, 'routeFor'>,
  attempt: AttemptRecord,
): UsageRoute | UsageRouteRefusal {
  const route = locator.routeFor(attempt.runner ?? null);
  if (route.kind === 'none') {
    return { ok: false, reason: route.reason };
  }
  if (route.remotePort === undefined) {
    return { ok: false, reason: 'no runner port recorded or configured' };
  }
  const sshHost = route.remoteHost !== undefined && route.remoteHost !== '' ? route.remoteHost : null;
  return {
    ok: true,
    remotePort: route.remotePort,
    sshHost,
    authFile: route.kind === 'installation' && route.authFile !== undefined ? route.authFile : null,
    transport: sshHost === null ? 'local' : 'ssh',
  };
}
