// @generated inbound contract scaffold — refined contract, implementation pending.
/** See this context's contracts registry in manifest.yaml. */
export type PullPeerMessagesResult = {
  readonly outcome: 'refused';
  readonly reason: 'not-implemented';
};

export interface PullPeerMessagesPort {
  pullPeerMessages(input: unknown): Promise<PullPeerMessagesResult>;
}
