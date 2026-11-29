// Outbound contract: answer whether an organisation is known to the installation.
/**
 * WakeOrganizationPort: answer read-only whether one (already validated)
 * organisation id is known. Unknown is `false`, never a guess; an
 * unreachable lookup throws and the caller reports
 * `organization-check-failed` rather than guessing either way.
 */
export interface WakeOrganizationPort {
  isKnownOrganization(organizationId: string): Promise<boolean>;
}
