/**
 * Minimal test suite for peer-message-records domain module (PB1).
 * Tests that the module loads and basic functions exist.
 */

import { describe, it, expect } from 'vitest'
import {
  acceptPeerMessagePost,
  parsePeerMessageRecord,
  peerMessageContentDigest,
  decidePeerIdempotency,
  routePeerMessage,
  raisePeerReplyDepth,
  PEER_MESSAGE_SNAPSHOT_LIMITS,
} from './peer-message-records.js'

describe('peer-message-records module', () => {
  it('constants exist', () => {
    expect(typeof PEER_MESSAGE_SNAPSHOT_LIMITS.maxDepth).toBe('number')
    expect(typeof PEER_MESSAGE_SNAPSHOT_LIMITS.maxKeys).toBe('number')
  })

  it('functions exist', () => {
    expect(typeof acceptPeerMessagePost).toBe('function')
    expect(typeof parsePeerMessageRecord).toBe('function')
    expect(typeof peerMessageContentDigest).toBe('function')
    expect(typeof decidePeerIdempotency).toBe('function')
    expect(typeof routePeerMessage).toBe('function')
    expect(typeof raisePeerReplyDepth).toBe('function')
  })

  it('accepts a valid owner note', () => {
    const result = acceptPeerMessagePost(
      {
        schemaVersion: 1,
        messageId: 'm1',
        correlationId: null,
        depth: 0,
        sender: { kind: 'owner', actor: 'owner' },
        senderBinding: 'session-token',
        target: { kind: 'role', role: 'shadow' },
        kind: 'note',
        trigger: null,
        urgency: 'ambient',
        subject: { runId: 'run1' },
        summary: 'A note about run run1.',
      },
      () => false,
    )
    expect(result.ok).toBe(true)
    const msg = result.message
    expect(Object.isFrozen(msg)).toBe(true)
    expect(Object.isFrozen(msg.sender)).toBe(true)
    expect(Object.isFrozen(msg.target)).toBe(true)
    expect(Object.isFrozen(msg.subject)).toBe(true)
  })

  it('refuses invalid depth', () => {
    const r = acceptPeerMessagePost(
      {
        schemaVersion: 1,
        messageId: 'm1',
        correlationId: null,
        depth: 3,
        sender: { kind: 'orchestrator', orchestratorId: 'm1' },
        target: { kind: 'role', role: 'primary' },
        kind: 'note',
        trigger: null,
        urgency: 'ambient',
        subject: { runId: 'run1' },
        summary: 'test',
      },
      () => false,
    )
    expect(r.ok).toBe(false)
    expect(r.code).toBe('peer-depth-exceeded')
  })

  it('refuses null input', () => {
    const r = acceptPeerMessagePost(null, () => false)
    expect(r.ok).toBe(false)
  })

  it('routePeerMessage basic', () => {
    const result = routePeerMessage(
      {
        schemaVersion: 1,
        messageId: 'm1',
        correlationId: null,
        depth: 0,
        sender: { kind: 'owner', actor: 'owner' },
        senderBinding: 'session-token',
        target: { kind: 'all' },
        kind: 'note',
        trigger: null,
        urgency: 'ambient',
        subject: { runId: 'run1' },
        summary: 'test',
      },
      { kind: 'orchestrator', orchestratorId: 'm1', role: 'primary' },
      () => false,
    )
    expect(result.ok).toBe(true)
  })

  it('peerMessageContentDigest returns invalid-record for hand-built object', () => {
    const handBuilt = {
      schemaVersion: 1,
      messageId: 'm1',
      correlationId: null,
      depth: 0,
      sender: { kind: 'owner', actor: 'owner' },
      senderBinding: 'session-token',
      target: { kind: 'role', role: 'shadow' },
      kind: 'note',
      trigger: null,
      urgency: 'ambient',
      subject: { runId: 'run1' },
      summary: 'test',
    }
    const result = peerMessageContentDigest(handBuilt)
    expect(result.ok).toBe(false)
    expect(result.code).toBe('invalid-record')
  })
})