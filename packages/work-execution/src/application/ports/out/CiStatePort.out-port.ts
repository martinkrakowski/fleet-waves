// CiStatePort: CI state of one exact head, read from the forge through the evidence context (plan §3.3, CI row). Unknown is never a pass.

export type CiState = 'pending' | 'passed' | 'failed' | 'unknown';
export type CiStateReason = 'read' | 'not-configured' | 'invalid-head' | 'unreadable' | 'head-moved';

export interface ReadHeadCiStateRequest {
  /** 40 lowercase hex. */
  readonly headSha: string;
  /**
   * Only `conductor premerge attest` sets this: every `mustPass` check must have passed, and the named
   * commit status does not count while it is pending and was posted by `posterLogin`.
   */
  readonly attestation?: {
    readonly mustPass: readonly string[];
    readonly ignorePendingStatus?: { readonly context: string; readonly posterLogin: string };
    /**
     * For a name listed here the check passes only when that app made it; without the field the name alone
     * decides. A list that is present but empty or malformed makes the rule unusable, so nothing passes.
     */
    readonly mustPassApps?: readonly { readonly context: string; readonly appSlug: string }[];
  };
}

export interface HeadCiStateRead {
  readonly headSha: string;
  readonly state: CiState;
  readonly reason: CiStateReason;
}

export interface CiStatePort {
  readHeadCiState(request: ReadHeadCiStateRequest): Promise<HeadCiStateRead>;
}
