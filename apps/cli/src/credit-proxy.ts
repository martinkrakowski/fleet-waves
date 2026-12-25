/** The key proxy the provider credit is read through: one check of its address for every reader. */
import { proxyCreditTransport, type InvariantCreditTransport } from '@fleet/work-execution';

/** True for an HTTP(S) proxy URL without user information, a query or a fragment. */
export function isSafeCreditProxyUrl(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.username === '' &&
      parsed.password === '' &&
      !/[?#]/.test(baseUrl)
    );
  } catch {
    return false;
  }
}

/** The credit transport of the environment; undefined for an absent, blank or refused proxy address. */
export function creditTransportFrom(
  env: Readonly<Record<string, string | undefined>>,
): InvariantCreditTransport | undefined {
  const baseUrl = env['FLEET_REVIEW_API_BASE_URL']?.trim() ?? '';
  return isSafeCreditProxyUrl(baseUrl) ? proxyCreditTransport(baseUrl) : undefined;
}
