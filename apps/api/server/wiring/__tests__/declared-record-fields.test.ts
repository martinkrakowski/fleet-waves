// The three evidence write routes answer and store declared record fields only.
// The real route handlers are served on a loopback HTTP server against the real
// composition roots, and what was stored is read from the file itself.
import "./nitro-globals.js";

import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp, createRouter, toNodeListener } from "h3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import findingDispositionPost from "../../routes/v1/findings/[id]/disposition.post";
import reviewReceiptPost from "../../routes/v1/reviews/[id]/receipt.post";
import verificationReceiptPost from "../../routes/v1/verifications/[id]/receipt.post";
import { configureFleetApiRuntime } from "../runtime";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const AT = "2026-12-18T08:00:00.000Z";
const IMPLEMENTER = "nvidia/z-ai/glm-5.3";
const REVIEWER = "openrouter/anthropic/claude-sonnet-4.5";
/** The web reader refuses an object or array deeper than this many levels, the root being the first. */
const WEB_DEPTH_LIMIT = 8;

/** One flat and one deeply nested field that no record declares. */
const UNDECLARED = {
  inventedFlat: "invented-flat-value",
  inventedNested: { a: { b: { c: { d: { e: { f: { g: { h: "invented-deep-value" } } } } } } } },
};

const IDENTITY = { assessmentId: "asm-1", projectId: "proj-1", attemptId: "att-1", candidateHeadSha: HEAD };
const SUBJECT = {
  kind: "attempt",
  projectId: "proj-1",
  attemptId: "att-1",
  chainName: null,
  integrationHeadSha: null,
  briefPackageDigest: null,
  baseCommit: null,
};
const FINDING = {
  findingId: "review-1",
  severity: "minor",
  summary: "A sample finding",
  filePath: "src/example.ts",
  line: 7,
  state: "unresolved",
  dispositionReason: null,
  dispositionEvidenceRef: null,
};
const VERIFICATION = {
  ...IDENTITY,
  hostId: "host-1",
  procedureName: "typecheck",
  result: "pass",
  exitCode: 0,
  evidenceRef: "evidence://check-1",
  policyRevision: "pol-1",
  completedAtIso: AT,
};
const REVIEW = {
  ...IDENTITY,
  reviewerModel: REVIEWER,
  implementerModel: IMPLEMENTER,
  readOnlyVerified: true,
  result: "pass",
  findings: [FINDING],
  evidenceRef: "evidence://review-1",
  policyRevision: "pol-1",
  completedAtIso: AT,
  subject: SUBJECT,
};
const DISPOSITION = {
  id: "disp-1",
  assessmentId: "asm-1",
  candidateHeadSha: HEAD,
  state: "fixed",
  reason: "The finding was addressed in the recorded head",
  evidenceRef: "evidence://disposition-1",
  recordedBy: "operator",
  recordedAtIso: AT,
};

function assessment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "asm-1",
    projectId: "proj-1",
    attemptId: "att-1",
    candidateHeadSha: HEAD,
    policyRevision: "pol-1",
    implementerModel: IMPLEMENTER,
    requiredChecks: [],
    state: "pending",
    verificationReceipts: [],
    reviewReceipts: [],
    findingDispositions: [],
    acceptanceReceiptId: null,
    blockers: [],
    revision: 0,
    updatedAtIso: AT,
    ...overrides,
  };
}

/** The deepest level of an object or array, the root being level one. */
function depthOf(value: unknown): number {
  if (value === null || typeof value !== "object") {
    return 0;
  }
  return 1 + Math.max(0, ...Object.values(value).map(depthOf));
}

let apiBaseUrl = "";
let apiServer: Server;
let stateDir = "";

beforeAll(async () => {
  const router = createRouter();
  router.add("/v1/verifications/:id/receipt", verificationReceiptPost, "post");
  router.add("/v1/reviews/:id/receipt", reviewReceiptPost, "post");
  router.add("/v1/findings/:id/disposition", findingDispositionPost, "post");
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
  await new Promise<void>((resolve) => apiServer.close(() => resolve()));
});

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "fleet-declared-fields-"));
  configureFleetApiRuntime({ stateDir });
});

afterEach(async () => {
  configureFleetApiRuntime(null);
  await rm(stateDir, { recursive: true, force: true });
});

const statePath = (): string => join(stateDir, "assessments.json");

async function seed(record: Record<string, unknown>): Promise<void> {
  await writeFile(statePath(), JSON.stringify([record]), "utf8");
}

async function post(path: string, body: unknown): Promise<{ text: string; envelope: unknown }> {
  const response = await fetch(`${apiBaseUrl}${path}`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.status).toBe(200);
  return { text, envelope: JSON.parse(text) as unknown };
}

/** The answer recorded the write, and neither it nor the file names an undeclared field. */
async function expectRecordedClean(answer: { text: string; envelope: unknown }): Promise<void> {
  expect(answer.envelope).toMatchObject({ code: "OK", result: { outcome: "recorded" } });
  expect(answer.text).not.toContain("invented");
  expect(await readFile(statePath(), "utf8")).not.toContain("invented");
}

describe("evidence write routes keep declared record fields only", () => {
  it("verification receipt route", async () => {
    await seed(assessment());
    const answer = await post("/v1/verifications/vr-1/receipt", {
      assessmentId: "asm-1",
      receipt: { ...VERIFICATION, ...UNDECLARED },
    });

    await expectRecordedClean(answer);
    expect(answer.envelope).toMatchObject({
      result: { assessment: { verificationReceipts: [{ ...VERIFICATION, id: "vr-1" }] } },
    });
  });

  it("review receipt route: findings and subject", async () => {
    await seed(assessment());
    const answer = await post("/v1/reviews/rr-1/receipt", {
      assessmentId: "asm-1",
      receipt: {
        ...REVIEW,
        subject: { ...SUBJECT, ...UNDECLARED },
        findings: [{ ...FINDING, ...UNDECLARED }],
      },
    });

    await expectRecordedClean(answer);
    expect(answer.envelope).toMatchObject({
      result: {
        assessment: {
          reviewReceipts: [{ subject: SUBJECT, findings: [{ ...FINDING, findingId: "rr-1:review-1" }] }],
        },
      },
    });
  });

  it("finding disposition route", async () => {
    await seed(assessment({ reviewReceipts: [{ ...REVIEW, id: "rr-1" }] }));
    const answer = await post("/v1/findings/review-1/disposition", {
      assessmentId: "asm-1",
      disposition: { ...DISPOSITION, ...UNDECLARED },
    });

    await expectRecordedClean(answer);
    expect(answer.envelope).toMatchObject({
      result: { assessment: { findingDispositions: [{ ...DISPOSITION, findingId: "review-1" }] } },
    });
  });

  it("a disposition on an old file answers within the web reader's depth", async () => {
    await seed(
      assessment({
        verificationReceipts: [{ ...VERIFICATION, id: "vr-1", ...UNDECLARED }],
        reviewReceipts: [
          {
            ...REVIEW,
            id: "rr-1",
            subject: { ...SUBJECT, ...UNDECLARED },
            findings: [{ ...FINDING, ...UNDECLARED }],
          },
        ],
        findingDispositions: [{ ...DISPOSITION, id: "disp-0", findingId: "review-0", ...UNDECLARED }],
      }),
    );
    const answer = await post("/v1/findings/review-1/disposition", {
      assessmentId: "asm-1",
      disposition: DISPOSITION,
    });

    await expectRecordedClean(answer);
    expect(depthOf(answer.envelope)).toBeLessThanOrEqual(WEB_DEPTH_LIMIT);
  });
});
