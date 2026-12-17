// @generated use-case scaffold — no operation is implemented.
import type { PullPeerMessagesPort, PullPeerMessagesResult } from '../ports/in/PullPeerMessagesPort.in-port.js';

export class PullPeerMessagesUseCase implements PullPeerMessagesPort {
  async pullPeerMessages(_input: unknown): Promise<PullPeerMessagesResult> {
    throw new Error('Not implemented: PullPeerMessagesUseCase');
  }

  async execute(_input: unknown): Promise<never> {
    throw new Error('Not implemented: PullPeerMessagesUseCase');
  }
}
