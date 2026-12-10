/**
 * The one rule for an ssh destination handed to a subprocess: a host, with an
 * optional `user@`, in a narrow alphabet, where neither the whole value nor
 * the host part can be read as an option.
 */

const SAFE_SSH_HOST_PATTERN = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+$/;

/** Whether `host` is safe to pass to ssh; anything that is not a string is not. */
export function isSafeSshHost(host: string): boolean {
  if (typeof host !== 'string' || host.startsWith('-')) {
    return false;
  }
  const atIndex = host.indexOf('@');
  if (atIndex !== -1 && host.slice(atIndex + 1).startsWith('-')) {
    return false;
  }
  return SAFE_SSH_HOST_PATTERN.test(host);
}
