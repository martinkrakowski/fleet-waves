// The /v1/reviews/:id/receipt route forwards only the fields the review
// receipt declares. An unlisted key is dropped at the boundary, so the
// evidence use case judges the receipt on its listed fields and no response
// ever names a stripped key. The real H3 route handler is served on a loopback
// HTTP server against the real composition roots; what reached the use case is
// read back from the real repository, never asserted on a stub alone.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp, createRouter, toNodeListener } from "h3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  EvidenceAssessmentRepositoryAdapter,
  REVIEW_RECEIPT_FIELDS,
} from "@fleet/evidence-and-acceptance";
import { AttemptRepositoryAdapter } from "@fleet/work-execution";

import reviewReceiptPost from "../../routes/v1/reviews/[id]/receipt.post";
import { configureEvidenceUseCases } from "../evidence/composition";
import { configureFleetApiRuntime } from "../runtime";
import { workComposition } from "../work/composition";

const ASSESSMENT_ID = "assessment-receipt-keys-1";
const ATTEMPT_ID = "attempt-receipt-keys-1";
const PROJECT_ID = "proj-receipt-keys-1";
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";
const SEAT_MODEL = "nvidia/z-ai/glm-5.3";
const REVIEWER_MODEL = "openrouter/anthropic/claude-sonnet-4.5";
const POLICY_REVISION = "policy-receipt-keys-1";
const COMPLETED_AT_ISO = "2026-12-18T08:00:00.000Z";
const EVIDENCE_REF = "evidence://review-receipt-keys-1";
/** A key the review receipt record does not declare. */
const UNLISTED_KEY = "inventedExtraField";
const UNLISTED_VALUE = "invented-extra-value";

interface Envelope {
  readonly operationId: string;
  readonly code: string;
  readonly result: {
    readonly outcome?: string;
    readonly reason?: string;
  } | null;
}

const createdDirs = new Set<string>();

async function makeTempDir(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "fleet-reviews-receipt-keys-"));
  createdDirs.add(directory);
  return directory;
}

/** Seed the assessment the receipt is recorded against, through the real repository. */
async function seedAssessment(stateDir: string): Promise<void> {
  const repo = new EvidenceAssessmentRepositoryAdapter({ stateDir });
  await repo.saveAssessment({
    id: ASSESSMENT_ID,
    projectId: PROJECT_ID,
    attemptId: ATTEMPT_ID,
    candidateHeadSha: HEAD_SHA,
    policyRevision: POLICY_REVISION,
    implementerModel: SEAT_MODEL,
    requiredChecks: ["typecheck"],
    state: "pending",
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 0,
    updatedAtIso: COMPLETED_AT_ISO,
  });
}

/** Seed one collected attempt whose recorded runner seat is the implementer. */
async function seedAttempt(stateDir: string): Promise<void> {
  const repo = new AttemptRepositoryAdapter({ stateDir });
  await repo.saveAttempt({
    id: ATTEMPT_ID,
    workOrderId: "wo-receipt-keys-1",
    kind: "initial",
    fixNumber: 0,
    priorAttemptId: null,
    worktreePath: join(stateDir, "lanes", ATTEMPT_ID),
    baseCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    state: "collected",
    outcome: "done",
    briefDigest: "digest-1",
    briefPackagePath: null,
    sessionId: "session-1",
    completionReceipt: null,
    artifacts: {
      headCommit: HEAD_SHA,
      commitsSinceBase: [],
      collectedArtifactPaths: [],
      notes: "missing",
    },
    runner: {
      kind: "opencode",
      remotePort: 4166,
      host: null,
      agent: null,
      model: SEAT_MODEL,
      variant: null,
    },
    createdAtIso: "2026-12-18T07:00:00.000Z",
    updatedAtIso: "2026-12-18T07:30:00.000Z",
  });
}

/** The receipts the use case really stored, read back through the real repository. */
async function readStoredReceipts(
  stateDir: string,
): Promise<readonly Record<string, unknown>[]> {
  const repo = new EvidenceAssessmentRepositoryAdapter({ stateDir });
  const assessment = await repo.findAssessmentById(ASSESSMENT_ID);
  if (assessment === null) {
    return [];
  }
  return assessment.reviewReceipts.map((receipt) => ({ ...receipt }));
}

/** The one stored receipt, or a failure naming only that none was stored. */
async function readStoredReceipt(stateDir: string): Promise<Record<string, unknown>> {
  const receipts = await readStoredReceipts(stateDir);
  expect(receipts).toHaveLength(1);
  const [receipt] = receipts;
  if (receipt === undefined) {
    throw new Error("no review receipt was stored");
  }
  return receipt;
}

/** The receipt the request body carries. */
function reviewReceipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    assessmentId: ASSESSMENT_ID,
    projectId: PROJECT_ID,
    attemptId: ATTEMPT_ID,
    candidateHeadSha: HEAD_SHA,
    reviewerModel: REVIEWER_MODEL,
    implementerModel: SEAT_MODEL,
    readOnlyVerified: true,
    result: "pass",
    findings: [],
    evidenceRef: EVIDENCE_REF,
    policyRevision: POLICY_REVISION,
    completedAtIso: COMPLETED_AT_ISO,
    ...overrides,
  };
}

/** The request body: the assessment the receipt belongs to, and the receipt. */
function receiptRequest(
  receipt: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    assessmentId: ASSESSMENT_ID,
    receipt,
    ...overrides,
  };
}

let apiBaseUrl = "";
let apiServer: Server;

beforeAll(async () => {
  const router = createRouter();
  router.add("/v1/reviews/:id/receipt", reviewReceiptPost, "post");
  const app = createApp();
  app.use(router);
  apiServer = createServer(toNodeListener(app));
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", () => resolve()));
  const address = apiServer.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  apiBaseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  apiServer.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    apiServer.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
  await Promise.all(
    [...createdDirs].map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

afterEach(() => {
  configureFleetApiRuntime(null);
});

async function postReceipt(
  receiptId: string,
  body: unknown,
): Promise<{ status: number; text: string; envelope: Envelope }> {
  const response = await fetch(
    `${apiBaseUrl}/v1/reviews/${encodeURIComponent(receiptId)}/receipt`,
    {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  const text = await response.text();
  return { status: response.status, text, envelope: JSON.parse(text) as Envelope };
}

describe("POST /v1/reviews/:id/receipt receipt keys", () => {
  it("receipt route: an unlisted key is dropped and never echoed", async () => {
    const stateDir = await makeTempDir();
    await seedAssessment(stateDir);
    await seedAttempt(stateDir);
    configureFleetApiRuntime({ stateDir });

    const response = await postReceipt(
      "receipt-unlisted-1",
      receiptRequest(reviewReceipt({ [UNLISTED_KEY]: UNLISTED_VALUE })),
    );

    expect(response.status).toBe(200);
    expect(response.envelope.code).toBe("OK");
    // The use case saw a receipt it could judge on its listed fields, so it
    // recorded it instead of refusing an undeclared key.
    expect(response.envelope.result?.outcome, response.envelope.result?.reason).toBe("recorded");
    // The strip is silent: the response names neither the key nor its value.
    expect(response.text).not.toContain(UNLISTED_KEY);
    expect(response.text).not.toContain(UNLISTED_VALUE);

    const stored = await readStoredReceipt(stateDir);
    expect(Object.keys(stored)).not.toContain(UNLISTED_KEY);
    expect(stored["id"]).toBe("receipt-unlisted-1");
  });

  it("receipt route: the unconfigured path strips unlisted keys too", async () => {
    const stateDir = await makeTempDir();
    await seedAssessment(stateDir);
    // Only the evidence context is configured: the work context resolves no
    // seat, so the route takes its unconfigured branch and forwards the
    // receipt itself.
    configureEvidenceUseCases({ stateDir });
    const resolveSeat = workComposition().resolveAttemptImplementerSeat;
    expect(resolveSeat).toBeDefined();
    await expect(resolveSeat?.(ATTEMPT_ID)).rejects.toThrow(/^Not implemented:/);

    const response = await postReceipt(
      "receipt-unconfigured-1",
      receiptRequest(reviewReceipt({ [UNLISTED_KEY]: UNLISTED_VALUE })),
    );

    expect(response.status).toBe(200);
    expect(response.envelope.code).toBe("OK");
    expect(response.envelope.result?.outcome, response.envelope.result?.reason).toBe("recorded");
    expect(response.text).not.toContain(UNLISTED_KEY);
    expect(response.text).not.toContain(UNLISTED_VALUE);

    const stored = await readStoredReceipt(stateDir);
    expect(Object.keys(stored)).not.toContain(UNLISTED_KEY);
    expect(stored["id"]).toBe("receipt-unconfigured-1");
  });

  it("receipt route: the route parameter still sets the receipt id", async () => {
    const stateDir = await makeTempDir();
    await seedAssessment(stateDir);
    await seedAttempt(stateDir);
    configureFleetApiRuntime({ stateDir });

    const response = await postReceipt(
      "receipt-from-route-1",
      receiptRequest(reviewReceipt({ id: "receipt-from-body-1" })),
    );

    expect(response.status).toBe(200);
    expect(response.envelope.result?.outcome, response.envelope.result?.reason).toBe("recorded");

    const stored = await readStoredReceipt(stateDir);
    expect(stored["id"]).toBe("receipt-from-route-1");
  });

  it("receipt route: a body with no receipt object is still refused by the use case", async () => {
    const stateDir = await makeTempDir();
    await seedAssessment(stateDir);
    await seedAttempt(stateDir);
    configureFleetApiRuntime({ stateDir });

    const response = await postReceipt("receipt-without-object-1", {
      assessmentId: ASSESSMENT_ID,
    });

    expect(response.status).toBe(200);
    expect(response.envelope.code).toBe("OK");
    expect(response.envelope.result?.outcome).toBe("rejected");
    expect(response.envelope.result?.reason).toContain("Review receipt belongs to head");
    expect(await readStoredReceipts(stateDir)).toEqual([]);
  });

  it("receipt route: every listed key still reaches the use case", async () => {
    const stateDir = await makeTempDir();
    await seedAssessment(stateDir);
    await seedAttempt(stateDir);
    configureFleetApiRuntime({ stateDir });

    const listed: Record<string, unknown> = {
      id: "receipt-listed-1",
      assessmentId: ASSESSMENT_ID,
      projectId: PROJECT_ID,
      attemptId: ATTEMPT_ID,
      candidateHeadSha: HEAD_SHA,
      reviewerModel: REVIEWER_MODEL,
      implementerModel: SEAT_MODEL,
      readOnlyVerified: true,
      result: "unknown",
      findings: [],
      evidenceRef: EVIDENCE_REF,
      policyRevision: POLICY_REVISION,
      completedAtIso: COMPLETED_AT_ISO,
      kind: "code-review",
      requestId: "request-receipt-keys-1",
      subject: {
        kind: "attempt",
        projectId: PROJECT_ID,
        attemptId: ATTEMPT_ID,
        chainName: null,
        integrationHeadSha: null,
        briefPackageDigest: null,
        baseCommit: null,
      },
      unknownReason: "empty",
      unreadableLength: 42,
      unreadableSha256: "a".repeat(64),
      diagnostics: {
        responseChars: 10,
        jsonParsed: true,
        verdictToken: "FAIL",
        findingsDeclared: 0,
        findingsParsed: 0,
        finishReason: "stop",
        truncated: false,
        inputChars: 99,
      },
      transport: "opencode",
      fallbackFrom: "api",
      fallbackCode: "timeout",
    };
    // Every key the receipt record declares is sent, and nothing else.
    expect([...Object.keys(listed)].sort()).toEqual([...REVIEW_RECEIPT_FIELDS].sort());

    const response = await postReceipt("receipt-listed-1", receiptRequest(listed));

    expect(response.status).toBe(200);
    expect(response.envelope.code).toBe("OK");
    expect(response.envelope.result?.outcome, response.envelope.result?.reason).toBe("recorded");

    const stored = await readStoredReceipt(stateDir);
    expect(Object.keys(stored).sort()).toEqual([...REVIEW_RECEIPT_FIELDS].sort());
    for (const [key, value] of Object.entries(listed)) {
      expect(stored[key]).toEqual(value);
    }
    expect(stored["id"]).toBe("receipt-listed-1");
  });
});
