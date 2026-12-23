import {
  isKnowledgeClaimKind,
  isKnowledgeTriageFlag,
  KNOWLEDGE_VERIFICATIONS,
  type KnowledgeClaimKind,
  type KnowledgeTriageFlag,
  type KnowledgeVerificationValue,
} from "@fleet/brief-knowledge";
import { isSecretShaped } from "@fleet/work-execution";
import { getQuery, setResponseStatus, type H3Event } from "h3";

import { getKnowledgeComposition } from "../../../wiring/knowledge/composition";
import { mapUseCaseFailure, resolveOperationId } from "../../../wiring/knowledge/errors";
import { envelope } from "../../../wiring/work/errors";

const MAX_ATTEMPT_ID_LENGTH = 128;
const MAX_CANDIDATES = 100;
const MAX_CLAIM_TEXT_LENGTH = 4_000;
const RESERVED_CANDIDATE_KEYS = ["__proto__", "constructor", "prototype"] as const;
const VERIFICATION_VALUES: readonly string[] = KNOWLEDGE_VERIFICATIONS;

interface CandidateListAnswer {
  readonly outcome: string;
  readonly candidates?: readonly unknown[];
}

interface CandidateProjection {
  readonly id: string;
  readonly projectId: string;
  readonly claimText: string | null;
  readonly claimKind: KnowledgeClaimKind;
  readonly verification: KnowledgeVerificationValue;
  readonly triageFlag: KnowledgeTriageFlag | null;
  readonly revision: number;
  readonly createdAtIso: string;
  readonly withheld: boolean;
}

interface ValidatedCandidate {
  readonly id: string;
  readonly projectId: string;
  readonly claimText: string;
  readonly claimKind: KnowledgeClaimKind;
  readonly verification: KnowledgeVerificationValue;
  readonly triageFlag: KnowledgeTriageFlag | null;
  readonly revision: number;
  readonly createdAtIso: string;
}

/** True when the value contains a Unicode control character. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.codePointAt(index) as number;
    if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** The one valid attempt id, or null when the query is outside the closed contract. */
function parseAttemptId(query: Record<string, unknown>): string | null {
  const keys = Object.keys(query);
  if (keys.length !== 1 || keys[0] !== "attemptId") {
    return null;
  }
  const attemptId = query.attemptId;
  if (
    typeof attemptId !== "string" ||
    attemptId.length === 0 ||
    attemptId.length > MAX_ATTEMPT_ID_LENGTH ||
    attemptId.trim().length === 0 ||
    hasControlCharacter(attemptId)
  ) {
    return null;
  }
  return attemptId;
}

/** One own data-property value; an accessor is present but has no readable value. */
function readOwnDataValue(
  record: Record<string, unknown>,
  key: string,
): { readonly present: boolean; readonly value: unknown } {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) {
    return { present: false, value: undefined };
  }
  return { present: true, value: descriptor.value };
}

/** True when the candidate owns a reserved key, whether enumerable or not. */
function hasReservedOwnKey(record: Record<string, unknown>): boolean {
  return RESERVED_CANDIDATE_KEYS.some((key) => Object.hasOwn(record, key));
}

/** Validate and copy one candidate's projected fields, or return null. */
function validateCandidate(raw: unknown): ValidatedCandidate | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  if (hasReservedOwnKey(candidate)) {
    return null;
  }

  const idField = readOwnDataValue(candidate, "id");
  const projectIdField = readOwnDataValue(candidate, "projectId");
  const claimTextField = readOwnDataValue(candidate, "claimText");
  const claimKindField = readOwnDataValue(candidate, "claimKind");
  const verificationField = readOwnDataValue(candidate, "verification");
  const triageFlagField = readOwnDataValue(candidate, "triageFlag");
  const revisionField = readOwnDataValue(candidate, "revision");
  const createdAtIsoField = readOwnDataValue(candidate, "createdAtIso");

  if (
    !idField.present ||
    typeof idField.value !== "string" ||
    !projectIdField.present ||
    typeof projectIdField.value !== "string" ||
    !claimTextField.present ||
    typeof claimTextField.value !== "string" ||
    !verificationField.present ||
    typeof verificationField.value !== "string" ||
    !VERIFICATION_VALUES.includes(verificationField.value) ||
    !revisionField.present ||
    typeof revisionField.value !== "number" ||
    !Number.isInteger(revisionField.value) ||
    !createdAtIsoField.present ||
    typeof createdAtIsoField.value !== "string"
  ) {
    return null;
  }

  const claimKind: KnowledgeClaimKind | undefined = !claimKindField.present
    ? "fact"
    : isKnowledgeClaimKind(claimKindField.value)
      ? claimKindField.value
      : undefined;
  const triageFlag: KnowledgeTriageFlag | null | undefined = !triageFlagField.present
    ? null
    : isKnowledgeTriageFlag(triageFlagField.value)
      ? triageFlagField.value
      : undefined;
  if (claimKind === undefined || triageFlag === undefined) {
    return null;
  }

  const id = idField.value;
  const projectId = projectIdField.value;
  const createdAtIso = createdAtIsoField.value;
  if (
    isSecretShaped(id) ||
    isSecretShaped(projectId) ||
    isSecretShaped(createdAtIso)
  ) {
    return null;
  }

  return {
    id,
    projectId,
    claimText: claimTextField.value,
    claimKind,
    verification: verificationField.value as KnowledgeVerificationValue,
    triageFlag,
    revision: revisionField.value,
    createdAtIso,
  };
}

/** Screen one validated claim text without retaining a text that must not leave. */
function screenClaimText(claimText: string): Pick<CandidateProjection, "claimText" | "withheld"> {
  if (claimText.length > MAX_CLAIM_TEXT_LENGTH) {
    return { claimText: null, withheld: true };
  }
  if (isSecretShaped(claimText)) {
    return { claimText: null, withheld: true };
  }
  return { claimText, withheld: false };
}

/** Project at most one hundred candidates after validating every projected field. */
function projectCandidates(rawCandidates: readonly unknown[]): CandidateProjection[] {
  const limited = rawCandidates.slice(0, MAX_CANDIDATES);
  const validated: ValidatedCandidate[] = [];
  for (const rawCandidate of limited) {
    const candidate = validateCandidate(rawCandidate);
    if (candidate === null) {
      throw new Error("Malformed knowledge candidate");
    }
    validated.push(candidate);
  }
  return validated.map((candidate) => {
    const screened = screenClaimText(candidate.claimText);
    return {
      id: candidate.id,
      projectId: candidate.projectId,
      claimText: screened.claimText,
      claimKind: candidate.claimKind,
      verification: candidate.verification,
      triageFlag: candidate.triageFlag,
      revision: candidate.revision,
      createdAtIso: candidate.createdAtIso,
      withheld: screened.withheld,
    };
  });
}

export default defineEventHandler(async (event: H3Event) => {
  const operationId = resolveOperationId(event);
  try {
    const attemptId = parseAttemptId(getQuery(event));
    if (attemptId === null) {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }

    const result: CandidateListAnswer = await getKnowledgeComposition().listCandidateClaims.execute({
      attemptId,
    });
    if (result.outcome === "rejected") {
      setResponseStatus(event, 400);
      return envelope(operationId, "INVALID_REQUEST");
    }
    if (result.outcome !== "listed" || !Array.isArray(result.candidates)) {
      throw new Error("Malformed knowledge candidate list");
    }

    const candidates = projectCandidates(result.candidates);
    return envelope(operationId, "OK", {
      candidates,
      total: result.candidates.length,
      truncated: result.candidates.length > MAX_CANDIDATES,
    });
  } catch (error) {
    const failure = mapUseCaseFailure(error, operationId);
    setResponseStatus(event, failure.status);
    return envelope(operationId, failure.body.code);
  }
});
