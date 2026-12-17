// @generated inbound contract scaffold — refined contract, implementation pending.
/** See this context's contracts registry in manifest.yaml. */
export type ConsultPeerResult = {
  readonly outcome: 'refused';
  readonly reason: 'not-implemented';
};

export interface ConsultPeerPort {
  consultPeer(input: unknown): Promise<ConsultPeerResult>;
}
