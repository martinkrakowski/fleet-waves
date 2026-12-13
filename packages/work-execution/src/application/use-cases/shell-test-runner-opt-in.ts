/**
 * Resolves whether a project's profile opts into the `sh tests/<name>.test.sh` gate shape. The answer comes only from
 * the stored project profile (the operator-set runner capability), never from a brief request or a frozen manifest, so
 * an edited brief cannot widen it. An unreadable, absent or retired profile, or no reader at all, is "not opted in".
 */
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';

export async function resolveShellTestRunner(
  profileRead: Pick<ProjectProfileReadPort, 'readProjectProfile'> | undefined,
  projectId: unknown,
): Promise<boolean> {
  if (profileRead === undefined || typeof projectId !== 'string' || projectId.length === 0) {
    return false;
  }
  try {
    const profile = await profileRead.readProjectProfile(projectId);
    return profile !== null && profile.status === 'active' && profile.shellTestRunner === true;
  } catch {
    return false;
  }
}
