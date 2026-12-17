// @generated inbound contract scaffold — refined contract, implementation pending.
/** See this context's contracts registry in manifest.yaml. */
export type SendPeerMessageResult = {
  readonly outcome: 'refused';
  readonly reason: 'not-implemented';
};

export interface SendPeerMessagePort {
  sendPeerMessage(input: unknown): Promise<SendPeerMessageResult>;
}
