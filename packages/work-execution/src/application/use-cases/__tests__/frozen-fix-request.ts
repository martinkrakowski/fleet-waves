import type {
  FreezeFixBrief,
  PrepareFixAttemptPort,
  PrepareFixAttemptRequest,
  PrepareFixAttemptResult,
} from '../../ports/in/PrepareFixAttemptPort.in-port.js';

/**
 * A fake fix prepare that keeps the port's order: the brief is frozen first, for an opencode seat, and a refused brief
 * prepares nothing. The answer sees the request with the frozen digest and path in it.
 */
export function freezingFixPort(
  answer: (request: PrepareFixAttemptRequest) => Promise<PrepareFixAttemptResult>,
): PrepareFixAttemptPort {
  return {
    prepareFixAttempt: async (request: PrepareFixAttemptRequest, freezeBrief?: FreezeFixBrief) => {
      const frozen = await freezeBrief?.('opencode');
      if (frozen?.outcome === 'refused') {
        return frozen;
      }
      const brief = frozen === undefined ? {} : { briefDigest: frozen.briefDigest, briefPackagePath: frozen.briefPackagePath };
      return answer({ ...request, ...brief });
    },
  };
}
