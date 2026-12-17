// @generated inbound contract scaffold — refined contract, implementation pending.
/** See this context's contracts registry in manifest.yaml. */
export type ConsultPeerResult = {
  readonly outcome: 'refused';
  readonly reason: 'not-implemented';
};

/** No request field is defined yet; a later station refines this contract. */
export type ConsultPeerRequest = Readonly<Record<string, never>>;

export interface ConsultPeerPort {
  consultPeer(input: ConsultPeerRequest): Promise<ConsultPeerResult>;
}
