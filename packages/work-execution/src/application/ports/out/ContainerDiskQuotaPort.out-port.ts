/**
 * ContainerDiskQuotaPort is the outbound contract for reading one lane
 * container's root disk-quota usage from its LXD parent host. The answer is
 * two byte counts or a named unavailable result: a quota that cannot be read
 * is a value, never a guess and never raw command output.
 */

/** One instance name, already validated by the installation loader. */
export interface ContainerDiskQuotaRequest {
  readonly instanceName: string;
}

/** One completed quota reading, or a named refusal to guess. */
export type ContainerDiskQuotaResult =
  | { readonly outcome: 'ok'; readonly usedBytes: number; readonly totalBytes: number }
  | { readonly outcome: 'unavailable'; readonly reason: 'quota-unknown' };

/** Read one container instance's root disk-quota usage, fail closed. */
export interface ContainerDiskQuotaPort {
  readContainerDiskQuota(request: ContainerDiskQuotaRequest): Promise<ContainerDiskQuotaResult>;
}
