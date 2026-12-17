// @generated inbound contract scaffold — refined contract, implementation pending.
/** See this context's contracts registry in manifest.yaml. */
export type PublishPeerTriggerResult = {
  readonly outcome: 'refused';
  readonly reason: 'not-implemented';
};

export interface PublishPeerTriggerPort {
  publishPeerTrigger(input: unknown): Promise<PublishPeerTriggerResult>;
}
