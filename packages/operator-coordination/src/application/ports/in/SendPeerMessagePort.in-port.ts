// @generated inbound contract scaffold — refined contract, implementation pending.
/** See this context's contracts registry in manifest.yaml. */
export type SendPeerMessageResult = {
  readonly outcome: 'refused';
  readonly reason: 'not-implemented';
};

/** No request field is defined yet; a later station refines this contract. */
export type SendPeerMessageRequest = Readonly<Record<string, never>>;

export interface SendPeerMessagePort {
  sendPeerMessage(input: SendPeerMessageRequest): Promise<SendPeerMessageResult>;
}
