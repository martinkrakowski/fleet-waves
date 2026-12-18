import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";

const MAX_SOURCE_BYTES = 262_144;
const MAX_ITEMS = 4_096;

const CANDIDATE_CARD_PATH = fileURLToPath(
  new URL("../candidate-card.tsx", import.meta.url),
);
const KEEPERS_TABLE_CARD_PATH = fileURLToPath(
  new URL("../keepers-table-card.tsx", import.meta.url),
);

type ReadFailureReason =
  | "invalid-input"
  | "read-failed"
  | "empty-file"
  | "budget-exhausted";

type BoundedReadResult =
  | { ok: true; source: string }
  | { ok: false; reason: ReadFailureReason };

type InspectionFailureReason = "invalid-input" | "untrusted-input";

type ViolationCode =
  | "missing-button"
  | "button-missing-onclick"
  | "button-onclick-missing-set-pending-kind"
  | "button-onclick-calls-on-disposition"
  | "missing-alert-box"
  | "alert-box-missing-open-prop"
  | "alert-box-open-not-bound-to-pending-kind"
  | "alert-box-on-confirm-missing-on-disposition"
  | "missing-confirmation-does-clause"
  | "missing-confirmation-does-not-clause"
  | "missing-live-route-clause"
  | "read-only-button"
  | "read-only-icon-button"
  | "read-only-alert-box"
  | "read-only-onclick";

interface Violation {
  code: ViolationCode;
  message: string;
  location?: string;
  line?: number;
  endLine?: number;
}

interface ConfirmationClauses {
  does: boolean;
  doesNot: boolean;
  liveRouteStatus: boolean;
}

interface ButtonChecks {
  total: number;
  allSetPendingKind: boolean;
  callsOnDispositionDirectly: boolean;
}

interface AlertBoxChecks {
  present: boolean;
  openPropPresent: boolean;
  openBoundToPendingKind: boolean;
  onConfirmCallsOnDisposition: boolean;
  bodyStartLine?: number;
  bodyEndLine?: number;
}

interface KnowledgeCardInspection {
  ok: true;
  fileName: string;
  source: string;
  compliant: boolean;
  violations: Violation[];
  clauses: ConfirmationClauses;
  buttons: ButtonChecks;
  alertBox: AlertBoxChecks;
}

interface ReadOnlyCardInspection {
  ok: true;
  fileName: string;
  mutatingSurfaces: string[];
  violations: Violation[];
}

type KnowledgeCardResult =
  | KnowledgeCardInspection
  | { ok: false; reason: InspectionFailureReason };

type ReadOnlyCardResult =
  | ReadOnlyCardInspection
  | { ok: false; reason: InspectionFailureReason };

type OpeningElement = ts.JsxOpeningElement | ts.JsxSelfClosingElement;

interface TextRange {
  text: string;
  startLine: number;
  endLine: number;
}

const temporaryDirectories: string[] = [];

function makeTemporaryFile(contents: string): string {
  const directory = mkdtempSync(join(tmpdir(), "fleet-knowledge-source-"));
  temporaryDirectories.push(directory);
  const filePath = join(directory, "source.tsx");
  writeFileSync(filePath, contents, "utf8");
  return filePath;
}

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "fleet-knowledge-source-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function decodeBoundedRead(
  buffer: Buffer,
  bytesRead: number,
  limit: number,
): BoundedReadResult {
  if (!Number.isSafeInteger(bytesRead) || bytesRead < 0) {
    return { ok: false, reason: "invalid-input" };
  }
  if (bytesRead === 0) {
    return { ok: false, reason: "empty-file" };
  }
  if (bytesRead > limit) {
    return { ok: false, reason: "budget-exhausted" };
  }
  return { ok: true, source: buffer.subarray(0, bytesRead).toString("utf8") };
}

function readBoundedSource(
  filePath: unknown,
  maxBytes?: unknown,
): BoundedReadResult {
  let fileDescriptor: number | undefined;
  try {
    if (
      typeof filePath !== "string" ||
      filePath.length === 0 ||
      filePath.includes("\0")
    ) {
      return { ok: false, reason: "invalid-input" };
    }

    const limit = maxBytes === undefined ? MAX_SOURCE_BYTES : maxBytes;
    if (
      typeof limit !== "number" ||
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      limit > MAX_SOURCE_BYTES
    ) {
      return { ok: false, reason: "invalid-input" };
    }

    fileDescriptor = openSync(filePath, "r");
    const fileStats = fstatSync(fileDescriptor);
    if (fileStats.size > limit) {
      return { ok: false, reason: "budget-exhausted" };
    }

    const buffer = Buffer.allocUnsafe(limit + 1);
    const bytesRead = readSync(fileDescriptor, buffer, 0, limit + 1, 0);
    return decodeBoundedRead(buffer, bytesRead, limit);
  } catch {
    return { ok: false, reason: "read-failed" };
  } finally {
    if (fileDescriptor !== undefined) {
      try {
        closeSync(fileDescriptor);
      } catch {
        // The bounded result is already decided; a close failure must not escape.
      }
    }
  }
}

function sourceWithinLimit(source: string): boolean {
  return (
    source.length > 0 &&
    source.length <= MAX_SOURCE_BYTES &&
    Buffer.byteLength(source, "utf8") <= MAX_SOURCE_BYTES
  );
}

function parseTsx(
  fileName: string,
  source: string,
): ts.SourceFile | undefined {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const parseDiagnostics = (
    sourceFile as ts.SourceFile & {
      parseDiagnostics: readonly ts.Diagnostic[];
    }
  ).parseDiagnostics;
  return parseDiagnostics.length === 0 ? sourceFile : undefined;
}

function openingTagName(
  opening: OpeningElement,
  sourceFile: ts.SourceFile,
): string {
  return opening.tagName.getText(sourceFile);
}

function collectOpeningElements(sourceFile: ts.SourceFile): OpeningElement[] {
  const openings: OpeningElement[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      openings.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return openings;
}

function collectAlertBoxElements(
  sourceFile: ts.SourceFile,
): Map<OpeningElement, ts.JsxElement> {
  const elements = new Map<OpeningElement, ts.JsxElement>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isJsxElement(node) &&
      openingTagName(node.openingElement, sourceFile) === "AlertBox"
    ) {
      elements.set(node.openingElement, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return elements;
}

function findAttribute(
  opening: OpeningElement,
  attributeName: string,
): ts.JsxAttribute | undefined {
  for (const property of opening.attributes.properties) {
    if (
      ts.isJsxAttribute(property) &&
      ts.isIdentifier(property.name) &&
      property.name.text === attributeName
    ) {
      return property;
    }
  }
  return undefined;
}

function attributeExpression(
  attribute: ts.JsxAttribute | undefined,
): ts.Expression | undefined {
  if (!attribute?.initializer || !ts.isJsxExpression(attribute.initializer)) {
    return undefined;
  }
  return attribute.initializer.expression;
}

function isPendingKindOpenExpression(expression: ts.Expression): boolean {
  if (
    !ts.isBinaryExpression(expression) ||
    expression.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken
  ) {
    return false;
  }

  const pendingKindOnLeft =
    ts.isIdentifier(expression.left) && expression.left.text === "pendingKind";
  const nullOnRight = expression.right.kind === ts.SyntaxKind.NullKeyword;
  const nullOnLeft = expression.left.kind === ts.SyntaxKind.NullKeyword;
  const pendingKindOnRight =
    ts.isIdentifier(expression.right) && expression.right.text === "pendingKind";

  return (
    (pendingKindOnLeft && nullOnRight) ||
    (nullOnLeft && pendingKindOnRight)
  );
}

function hasCall(
  node: ts.Node,
  predicate: (call: ts.CallExpression) => boolean,
): boolean {
  let found = false;
  const visit = (candidate: ts.Node): void => {
    if (found) {
      return;
    }
    if (ts.isCallExpression(candidate) && predicate(candidate)) {
      found = true;
      return;
    }
    ts.forEachChild(candidate, visit);
  };
  visit(node);
  return found;
}

function isPendingKindCall(call: ts.CallExpression): boolean {
  const [argument] = call.arguments;
  return (
    ts.isIdentifier(call.expression) &&
    call.expression.text === "setPendingKind" &&
    call.arguments.length === 1 &&
    argument !== undefined &&
    ts.isIdentifier(argument) &&
    argument.text === "kind"
  );
}

function isDirectDispositionCall(call: ts.CallExpression): boolean {
  return (
    ts.isIdentifier(call.expression) && call.expression.text === "onDisposition"
  );
}

function isExpectedDispositionCall(call: ts.CallExpression): boolean {
  if (
    !ts.isIdentifier(call.expression) ||
    call.expression.text !== "onDisposition" ||
    call.arguments.length !== 2
  ) {
    return false;
  }

  const [candidateId, kind] = call.arguments;
  return (
    candidateId !== undefined &&
    kind !== undefined &&
    ts.isPropertyAccessExpression(candidateId) &&
    ts.isIdentifier(candidateId.expression) &&
    candidateId.expression.text === "cand" &&
    candidateId.name.text === "id" &&
    ts.isIdentifier(kind) &&
    kind.text === "pendingKind"
  );
}

function nodeText(node: ts.Node, sourceFile: ts.SourceFile): string {
  if (ts.isJsxText(node)) {
    return node.text;
  }
  if (ts.isJsxExpression(node) && node.expression) {
    return node.expression.getText(sourceFile);
  }
  return node.getText(sourceFile);
}

function trimmedNodeRange(
  node: ts.Node,
  sourceFile: ts.SourceFile,
): TextRange | undefined {
  const rawText = node.getText(sourceFile);
  const withoutLeadingSpace = rawText.trimStart();
  if (withoutLeadingSpace.length === 0) {
    return undefined;
  }

  const leadingLength = rawText.length - withoutLeadingSpace.length;
  const trimmedText = withoutLeadingSpace.trimEnd();
  const nodeStart = node.getStart(sourceFile);
  const startPosition = nodeStart + leadingLength;
  const endPosition = nodeStart + leadingLength + trimmedText.length;
  const start = sourceFile.getLineAndCharacterOfPosition(startPosition);
  const end = sourceFile.getLineAndCharacterOfPosition(endPosition);

  return {
    text: nodeText(node, sourceFile),
    startLine: start.line + 1,
    endLine: end.line + 1,
  };
}

function alertBoxBody(
  element: ts.JsxElement,
  sourceFile: ts.SourceFile,
): TextRange | undefined {
  const ranges = element.children
    .map((child) => trimmedNodeRange(child, sourceFile))
    .filter((range): range is TextRange => range !== undefined);
  if (ranges.length === 0) {
    return undefined;
  }

  return {
    text: ranges.map((range) => range.text).join(" "),
    startLine: Math.min(...ranges.map((range) => range.startLine)),
    endLine: Math.max(...ranges.map((range) => range.endLine)),
  };
}

function expressionRange(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
): { line: number; endLine: number } {
  const start = sourceFile.getLineAndCharacterOfPosition(
    expression.getStart(sourceFile),
  );
  const end = sourceFile.getLineAndCharacterOfPosition(expression.getEnd());
  return { line: start.line + 1, endLine: end.line + 1 };
}

function violationLocation(
  fileName: string,
  line: number,
  endLine: number,
): string {
  return `${basename(fileName)}:${line}-${endLine}`;
}

function bodyStatements(body: string): string[] {
  return body
    .toLowerCase()
    .split(/[.;,!?]+/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

function statesWhatActionDoes(body: string): boolean {
  return bodyStatements(body).some(
    (statement) =>
      /\brecord(?:s|ed|ing)?\b/.test(statement) &&
      /\bdisposition\b/.test(statement) &&
      /\bbrowser\b/.test(statement) &&
      !/\b(?:no|not|never|nothing)\b/.test(statement),
  );
}

function statesWhatActionDoesNotDo(body: string): boolean {
  const canonicalNegativePatterns = [
    /\bno\s+(?:a\s+)?keeper\s+or\s+(?:a\s+)?policy(?:\s+files?)?\s+(?:is|are|will be|would be|gets|will get)?\s*(?:written|published|saved|persisted)\b/,
    /\bno\s+(?:a\s+)?policy\s+or\s+(?:a\s+)?keeper(?:\s+files?)?\s+(?:is|are|will be|would be|gets|will get)?\s*(?:written|published|saved|persisted)\b/,
    /\b(?:does|do|will|can)\s+not\s+(?:write|publish|save|persist)\b[^.;]{0,100}\bkeeper\b[^.;]{0,100}\bpolicy\b/,
    /\b(?:does|do|will|can)\s+not\s+(?:write|publish|save|persist)\b[^.;]{0,100}\bpolicy\b[^.;]{0,100}\bkeeper\b/,
    /\bneither\s+(?:a\s+)?keeper\s+nor\s+(?:a\s+)?policy(?:\s+files?)?\s+(?:is|are|will be|would be|gets|will get)?\s*(?:written|published|saved|persisted)\b/,
  ];
  const hasPositiveWrite = (statement: string): boolean => {
    const passiveWrite =
      /\b(?:(?:a|an|the|any)\s+)?(?:keeper|policy)(?:\s+files?)?\s+(?:is|are|will be|would be|gets|will get)\s+(?:written|published|saved|persisted)\b/.test(
        statement,
      );
    const activeWriteThenTarget =
      /\b(?:write|writes|writing|publish|publishes|publishing|save|saves|saving|persist|persists|persisting)\b[^.;]{0,100}\b(?:keeper|policy)\b/.test(
        statement,
      );
    const activeTargetThenWrite =
      /\b(?:keeper|policy)\b[^.;]{0,100}\b(?:write|writes|writing|publish|publishes|publishing|save|saves|saving|persist|persists|persisting)\b/.test(
        statement,
      );
    return passiveWrite || activeWriteThenTarget || activeTargetThenWrite;
  };

  let foundCanonicalNegative = false;
  for (const statement of bodyStatements(body)) {
    let remainder = statement;
    for (const pattern of canonicalNegativePatterns) {
      const match = remainder.match(pattern);
      if (match) {
        foundCanonicalNegative = true;
        remainder = remainder.replace(pattern, " ");
      }
    }
    if (hasPositiveWrite(remainder)) {
      return false;
    }
  }
  return foundCanonicalNegative;
}

function statesLiveRouteStatus(body: string): boolean {
  const normalized = body.toLowerCase();
  return (
    /\bno\s+live[- ]route\s+(?:does not exist|doesn't exist|exists?|is\s+(?:available|missing|absent|unavailable|not\s+available)|has not been implemented)\b/.test(
      normalized,
    ) ||
    /\bthere\s+(?:is|are)\s+no\s+live[- ]route\b/.test(normalized) ||
    /\blive[- ]route\s+(?:does not exist|doesn't exist|is\s+(?:missing|absent|unavailable|not\s+available)|has not been implemented)\b/.test(
      normalized,
    ) ||
    /\bwhether\s+a\s+live[- ]route\s+exists\s+yet\s*:\s*no\b/.test(
      normalized,
    )
  );
}

function analyzeKnowledgeCardSource(
  fileName: string,
  source: string,
): KnowledgeCardResult {
  const sourceFile = parseTsx(fileName, source);
  if (!sourceFile) {
    return { ok: false, reason: "invalid-input" };
  }

  const openings = collectOpeningElements(sourceFile);
  const buttonOpenings = openings.filter(
    (opening) => openingTagName(opening, sourceFile) === "Button",
  );
  const alertBoxOpenings = openings.filter(
    (opening) => openingTagName(opening, sourceFile) === "AlertBox",
  );

  const violations: Violation[] = [];
  let allButtonsSetPendingKind = buttonOpenings.length > 0;
  let buttonCallsOnDispositionDirectly = false;

  if (buttonOpenings.length === 0) {
    violations.push({
      code: "missing-button",
      message: "A disposition button must open the confirmation AlertBox.",
    });
  }

  for (const opening of buttonOpenings) {
    const onClick = attributeExpression(findAttribute(opening, "onClick"));
    if (!onClick) {
      allButtonsSetPendingKind = false;
      violations.push({
        code: "button-missing-onclick",
        message: "Every disposition button must set pending state in onClick.",
      });
      continue;
    }

    const range = expressionRange(onClick, sourceFile);
    const location = violationLocation(fileName, range.line, range.endLine);
    if (!hasCall(onClick, isPendingKindCall)) {
      allButtonsSetPendingKind = false;
      violations.push({
        code: "button-onclick-missing-set-pending-kind",
        message: "A disposition button must set pendingKind(kind), not act directly.",
        location,
        line: range.line,
        endLine: range.endLine,
      });
    }
    if (hasCall(onClick, isDirectDispositionCall)) {
      buttonCallsOnDispositionDirectly = true;
      violations.push({
        code: "button-onclick-calls-on-disposition",
        message: "A disposition button must not call onDisposition directly.",
        location,
        line: range.line,
        endLine: range.endLine,
      });
    }
  }

  const clauses: ConfirmationClauses = {
    does: alertBoxOpenings.length > 0,
    doesNot: alertBoxOpenings.length > 0,
    liveRouteStatus: alertBoxOpenings.length > 0,
  };
  let alertBoxOpenPropPresent = alertBoxOpenings.length > 0;
  let alertBoxOpenBoundToPendingKind = alertBoxOpenings.length > 0;
  let alertBoxOnConfirmCallsOnDisposition = alertBoxOpenings.length > 0;
  let firstAlertBoxBody: TextRange | undefined;

  if (alertBoxOpenings.length === 0) {
    violations.push({
      code: "missing-alert-box",
      message: "A disposition action must be confirmed through AlertBox.",
    });
  } else {
    const alertBoxElements = collectAlertBoxElements(sourceFile);
    for (const alertBoxOpening of alertBoxOpenings) {
      const openAttribute = findAttribute(alertBoxOpening, "open");
      const openExpression = attributeExpression(openAttribute);
      const openPropPresent = openAttribute !== undefined;
      const openBoundToPendingKind =
        openExpression !== undefined && isPendingKindOpenExpression(openExpression);
      alertBoxOpenPropPresent &&= openPropPresent;
      alertBoxOpenBoundToPendingKind &&= openBoundToPendingKind;
      if (!openPropPresent) {
        violations.push({
          code: "alert-box-missing-open-prop",
          message: "AlertBox must declare an open prop.",
        });
      } else if (!openBoundToPendingKind) {
        violations.push({
          code: "alert-box-open-not-bound-to-pending-kind",
          message:
            "AlertBox open must be pendingKind !== null so a disposition button opens the confirmation.",
        });
      }

      const onConfirm = attributeExpression(
        findAttribute(alertBoxOpening, "onConfirm"),
      );
      const onConfirmCallsOnDisposition =
        onConfirm !== undefined && hasCall(onConfirm, isExpectedDispositionCall);
      alertBoxOnConfirmCallsOnDisposition &&= onConfirmCallsOnDisposition;
      if (!onConfirmCallsOnDisposition) {
        violations.push({
          code: "alert-box-on-confirm-missing-on-disposition",
          message:
            "AlertBox onConfirm must call onDisposition(cand.id, pendingKind).",
        });
      }

      const alertBoxElement = alertBoxElements.get(alertBoxOpening);
      const body = alertBoxElement
        ? alertBoxBody(alertBoxElement, sourceFile)
        : undefined;
      firstAlertBoxBody ??= body;

      const bodyDoes = body ? statesWhatActionDoes(body.text) : false;
      const bodyDoesNot = body ? statesWhatActionDoesNotDo(body.text) : false;
      const bodyHasLiveRouteStatus = body
        ? statesLiveRouteStatus(body.text)
        : false;
      clauses.does &&= bodyDoes;
      clauses.doesNot &&= bodyDoesNot;
      clauses.liveRouteStatus &&= bodyHasLiveRouteStatus;

      const bodyLocation =
        body && violationLocation(fileName, body.startLine, body.endLine);
      const bodyLine = body?.startLine;
      const bodyEndLine = body?.endLine;
      if (!bodyDoes) {
        violations.push({
          code: "missing-confirmation-does-clause",
          message: "The confirmation body must state what the action does.",
          location: bodyLocation,
          line: bodyLine,
          endLine: bodyEndLine,
        });
      }
      if (!bodyDoesNot) {
        violations.push({
          code: "missing-confirmation-does-not-clause",
          message:
            "The confirmation body must state what the action does not do.",
          location: bodyLocation,
          line: bodyLine,
          endLine: bodyEndLine,
        });
      }
      if (!bodyHasLiveRouteStatus) {
        violations.push({
          code: "missing-live-route-clause",
          message:
            "The confirmation body must state whether a live route exists yet.",
          location: bodyLocation,
          line: bodyLine,
          endLine: bodyEndLine,
        });
      }
    }
  }

  const alertBoxChecks: AlertBoxChecks = {
    present: alertBoxOpenings.length > 0,
    openPropPresent: alertBoxOpenPropPresent,
    openBoundToPendingKind: alertBoxOpenBoundToPendingKind,
    onConfirmCallsOnDisposition: alertBoxOnConfirmCallsOnDisposition,
    bodyStartLine: firstAlertBoxBody?.startLine,
    bodyEndLine: firstAlertBoxBody?.endLine,
  };

  return {
    ok: true,
    fileName,
    source,
    compliant: violations.length === 0,
    violations,
    clauses,
    buttons: {
      total: buttonOpenings.length,
      allSetPendingKind: allButtonsSetPendingKind,
      callsOnDispositionDirectly: buttonCallsOnDispositionDirectly,
    },
    alertBox: alertBoxChecks,
  };
}

function inspectKnowledgeCardSource(input: unknown): KnowledgeCardResult {
  try {
    if (typeof input === "string") {
      if (!sourceWithinLimit(input)) {
        return { ok: false, reason: "invalid-input" };
      }
      return analyzeKnowledgeCardSource("<inline-source>", input);
    }

    if (input === null || input === undefined || typeof input !== "object") {
      return { ok: false, reason: "invalid-input" };
    }

    if (Array.isArray(input)) {
      const arrayLength = (input as unknown[]).length;
      if (!Number.isSafeInteger(arrayLength) || arrayLength > MAX_ITEMS) {
        return { ok: false, reason: "invalid-input" };
      }
      for (let index = 0; index < arrayLength; index += 1) {
        if (!(index in input)) {
          return { ok: false, reason: "invalid-input" };
        }
      }
      return { ok: false, reason: "invalid-input" };
    }

    const fileNameDescriptor = Object.getOwnPropertyDescriptor(
      input,
      "fileName",
    );
    const sourceDescriptor = Object.getOwnPropertyDescriptor(input, "source");
    const lengthDescriptor = Object.getOwnPropertyDescriptor(input, "length");

    if (
      (fileNameDescriptor !== undefined &&
        !("value" in fileNameDescriptor)) ||
      (sourceDescriptor !== undefined && !("value" in sourceDescriptor)) ||
      (lengthDescriptor !== undefined && !("value" in lengthDescriptor))
    ) {
      return { ok: false, reason: "untrusted-input" };
    }

    if (
      lengthDescriptor !== undefined &&
      typeof lengthDescriptor.value === "number"
    ) {
      return { ok: false, reason: "invalid-input" };
    }

    const prototype = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null) {
      return { ok: false, reason: "invalid-input" };
    }

    const keys = Object.keys(input);
    for (const reservedKey of ["__proto__", "constructor", "prototype"]) {
      if (Object.prototype.hasOwnProperty.call(input, reservedKey)) {
        return { ok: false, reason: "invalid-input" };
      }
    }

    const ownNames = Object.getOwnPropertyNames(input);
    if (
      ownNames.length !== 2 ||
      !Object.prototype.hasOwnProperty.call(input, "fileName") ||
      !Object.prototype.hasOwnProperty.call(input, "source") ||
      keys.length !== 2 ||
      Object.getOwnPropertySymbols(input).length !== 0
    ) {
      return { ok: false, reason: "invalid-input" };
    }

    if (
      fileNameDescriptor === undefined ||
      sourceDescriptor === undefined ||
      !("value" in fileNameDescriptor) ||
      !("value" in sourceDescriptor)
    ) {
      return { ok: false, reason: "invalid-input" };
    }

    const fileName: unknown = fileNameDescriptor.value;
    const source: unknown = sourceDescriptor.value;
    if (
      typeof fileName !== "string" ||
      fileName.length === 0 ||
      Buffer.byteLength(fileName, "utf8") > MAX_SOURCE_BYTES ||
      typeof source !== "string" ||
      !sourceWithinLimit(source)
    ) {
      return { ok: false, reason: "invalid-input" };
    }

    return analyzeKnowledgeCardSource(fileName, source);
  } catch {
    // A revoked Proxy or a throwing reflection trap is untrusted input, never a
    // source inspection result. A Proxy that consistently lies in every trap
    // remains an accepted residual of source-level inspection.
    return { ok: false, reason: "untrusted-input" };
  }
}

function analyzeReadOnlyCardSource(
  fileName: string,
  source: string,
): ReadOnlyCardResult {
  const sourceFile = parseTsx(fileName, source);
  if (!sourceFile) {
    return { ok: false, reason: "invalid-input" };
  }

  const mutatingSurfaces: string[] = [];
  const violations: Violation[] = [];
  for (const opening of collectOpeningElements(sourceFile)) {
    const tagName = openingTagName(opening, sourceFile);
    if (tagName === "Button" || tagName === "button") {
      mutatingSurfaces.push("<Button>");
      violations.push({
        code: "read-only-button",
        message: "A read-only table must not expose a Button.",
      });
    } else if (tagName === "IconButton") {
      mutatingSurfaces.push("<IconButton>");
      violations.push({
        code: "read-only-icon-button",
        message: "A read-only table must not expose an IconButton.",
      });
    } else if (tagName === "AlertBox") {
      mutatingSurfaces.push("<AlertBox>");
      violations.push({
        code: "read-only-alert-box",
        message: "A read-only table must not expose an AlertBox.",
      });
    }

    if (findAttribute(opening, "onClick")) {
      mutatingSurfaces.push("onClick");
      violations.push({
        code: "read-only-onclick",
        message: "A read-only table must not expose an onClick action.",
      });
    }
  }

  return {
    ok: true,
    fileName,
    mutatingSurfaces,
    violations,
  };
}

function inspectReadOnlyCardSource(input: unknown): ReadOnlyCardResult {
  try {
    const inspected = inspectKnowledgeCardSource(input);
    if (!inspected.ok) {
      return inspected;
    }
    return analyzeReadOnlyCardSource(inspected.fileName, inspected.source);
  } catch {
    return { ok: false, reason: "untrusted-input" };
  }
}

function inspectSuccessfulKnowledgeCardSource(
  source: string,
): KnowledgeCardInspection {
  const result = inspectKnowledgeCardSource(source);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error("fixture could not be inspected");
  }
  return result;
}

const COMPLIANT_FIXTURE = `
export function Example({ cand }: { cand: Candidate }) {
  return (
    <>
      <Button onClick={() => setPendingKind(kind)}>Accept</Button>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming records this disposition in this browser only; no keeper or
        policy file is written from this station. No live route exists yet.
      </AlertBox>
    </>
  );
}
`;

const MISSING_ALERT_BOX_OPEN_FIXTURE = COMPLIANT_FIXTURE.replace(
  "        open={pendingKind !== null}\n",
  "",
);

const PERMANENTLY_CLOSED_ALERT_BOX_FIXTURE = COMPLIANT_FIXTURE.replace(
  "open={pendingKind !== null}",
  "open={false}",
);

const UNRELATED_ALERT_BOX_OPEN_FIXTURE = COMPLIANT_FIXTURE.replace(
  "open={pendingKind !== null}",
  "open={dialogOpen}",
);

const DIRECT_DISPOSITION_FIXTURE = `
export function Example({ cand }: { cand: Candidate }) {
  return (
    <>
      <Button onClick={() => onDisposition(cand.id, kind)}>Accept</Button>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming records this disposition in this browser only; no keeper or
        policy file is written from this station. No live route exists yet.
      </AlertBox>
    </>
  );
}
`;

const MISSING_LIVE_ROUTE_FIXTURE = `
export function Example({ cand }: { cand: Candidate }) {
  return (
    <>
      <Button onClick={() => setPendingKind(kind)}>Accept</Button>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming records this disposition in this browser only; no keeper or
        policy file is written from this station.
      </AlertBox>
    </>
  );
}
`;

const MISSING_DOES_FIXTURE = `
export function Example({ cand }: { cand: Candidate }) {
  return (
    <>
      <Button onClick={() => setPendingKind(kind)}>Accept</Button>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming changes this browser view only; no keeper or policy file is
        written from this station. No live route exists yet.
      </AlertBox>
    </>
  );
}
`;

const MISSING_DOES_NOT_FIXTURE = `
export function Example({ cand }: { cand: Candidate }) {
  return (
    <>
      <Button onClick={() => setPendingKind(kind)}>Accept</Button>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming records this disposition in this browser only. No live route
        exists yet.
      </AlertBox>
    </>
  );
}
`;

const READ_ONLY_VIOLATION_FIXTURE = `
export function Example() {
  return (
    <>
      <Button>Mutate</Button>
      <IconButton>Mutate</IconButton>
      <AlertBox onConfirm={() => {}}>Confirm</AlertBox>
      <div onClick={() => {}}>Mutate</div>
    </>
  );
}
`;

const MULTIPLE_ALERT_BOX_FIXTURE = `
export function Example({ cand }: { cand: Candidate }) {
  return (
    <>
      <Button onClick={() => setPendingKind(kind)}>Accept</Button>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming records this disposition in this browser only; no keeper or
        policy file is written from this station. No live route exists yet.
      </AlertBox>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming records this disposition in this browser only; no keeper or
        policy file is written from this station.
      </AlertBox>
    </>
  );
}
`;

const CONTRADICTORY_DOES_NOT_FIXTURE = `
export function Example({ cand }: { cand: Candidate }) {
  return (
    <>
      <Button onClick={() => setPendingKind(kind)}>Accept</Button>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming records this disposition in this browser only. No keeper or
        policy file is written, and we will write a policy file. No live route
        exists yet.
      </AlertBox>
    </>
  );
}
`;

const NON_STATUS_LIVE_ROUTE_FIXTURE = `
export function Example({ cand }: { cand: Candidate }) {
  return (
    <>
      <Button onClick={() => setPendingKind(kind)}>Accept</Button>
      <AlertBox
        open={pendingKind !== null}
        onConfirm={() => onDisposition(cand.id, pendingKind)}
      >
        Confirming records this disposition in this browser only; no keeper or
        policy file is written from this station. No live route is needed.
      </AlertBox>
    </>
  );
}
`;

describe("knowledge card source inspection", () => {
  it("refuses null, undefined, empty filePath, wrong primitives, and out-of-range maxBytes with invalid-input", () => {
    const validPath = makeTemporaryFile("source");
    for (const invalidPath of [
      null,
      undefined,
      "",
      42,
      true,
      {},
      [],
      "bad\0path",
    ]) {
      expect(readBoundedSource(invalidPath)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }

    for (const invalidLimit of [
      null,
      "10",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      0,
      -1,
      MAX_SOURCE_BYTES + 1,
    ]) {
      expect(readBoundedSource(validPath, invalidLimit)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }

    expect(readBoundedSource(validPath, undefined)).toEqual({
      ok: true,
      source: "source",
    });
  });

  it("refuses missing or unreadable file path with read-failed", () => {
    const directory = makeTemporaryDirectory();
    expect(readBoundedSource(join(directory, "missing.tsx"))).toEqual({
      ok: false,
      reason: "read-failed",
    });
    expect(readBoundedSource(directory)).toEqual({
      ok: false,
      reason: "read-failed",
    });
  });

  it("refuses empty file with empty-file", () => {
    expect(readBoundedSource(makeTemporaryFile(""))).toEqual({
      ok: false,
      reason: "empty-file",
    });
  });

  it("refuses file exceeding maxBytes via fstatSync and bounded readSync with budget-exhausted", () => {
    const filePath = makeTemporaryFile("abc");
    expect(readBoundedSource(filePath, 2)).toEqual({
      ok: false,
      reason: "budget-exhausted",
    });
    expect(
      decodeBoundedRead(Buffer.from("abc", "utf8"), 3, 2),
    ).toEqual({
      ok: false,
      reason: "budget-exhausted",
    });
  });

  it("refuses null, undefined, arrays, sparse arrays, array-likes, non-iterables, enormous length, and reserved keys", () => {
    const sparseArray: unknown[] = [];
    sparseArray.length = 2;
    const enormousArray = new Array<unknown>(MAX_ITEMS + 1);
    let enormousArrayHasCalls = 0;
    const trappedEnormousArray = new Proxy(enormousArray, {
      has(target, property) {
        enormousArrayHasCalls += 1;
        return Reflect.has(target, property);
      },
    });

    const invalidInputs: unknown[] = [
      null,
      undefined,
      42,
      true,
      Symbol("wrong primitive"),
      () => "wrong primitive",
      "",
      "a".repeat(MAX_SOURCE_BYTES + 1),
      ["source"],
      sparseArray,
      enormousArray,
      trappedEnormousArray,
      { length: 0 },
      { length: MAX_ITEMS + 1 },
      { fileName: "", source: "source" },
      { fileName: "card.tsx", source: "" },
      { fileName: "card.tsx", source: "source", extra: true },
    ];

    for (const reservedKey of ["__proto__", "constructor", "prototype"]) {
      const reserved = { fileName: "card.tsx", source: "source" };
      Object.defineProperty(reserved, reservedKey, {
        value: "reserved",
        enumerable: true,
        configurable: true,
        writable: true,
      });
      invalidInputs.push(reserved);
    }

    for (const invalidInput of invalidInputs) {
      expect(inspectKnowledgeCardSource(invalidInput)).toEqual({
        ok: false,
        reason: "invalid-input",
      });
    }
    expect(enormousArrayHasCalls).toBe(0);

    const validRecord = inspectKnowledgeCardSource({
      fileName: "card.tsx",
      source: "source",
    });
    expect(validRecord.ok).toBe(true);
  });

  it("refuses object with throwing or side-effecting getter without invoking it", () => {
    let getterCalls = 0;
    const throwingGetter = Object.defineProperties(
      {},
      {
        fileName: {
          enumerable: true,
          get: () => {
            getterCalls += 1;
            throw new Error("must not run");
          },
        },
        source: {
          enumerable: true,
          value: "source",
          writable: false,
        },
      },
    );

    expect(inspectKnowledgeCardSource(throwingGetter)).toEqual({
      ok: false,
      reason: "untrusted-input",
    });
    expect(getterCalls).toBe(0);
  });

  it("refuses revoked Proxy without throwing and returns untrusted-input", () => {
    const revoked = Proxy.revocable(
      { fileName: "card.tsx", source: "source" },
      {},
    );
    revoked.revoke();

    let result: KnowledgeCardResult | undefined;
    expect(() => {
      result = inspectKnowledgeCardSource(revoked.proxy);
    }).not.toThrow();
    expect(result).toEqual({ ok: false, reason: "untrusted-input" });
  });

  it("accepts a compliant TSX fixture with all confirmation clauses", () => {
    const result = inspectKnowledgeCardSource(COMPLIANT_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("compliant fixture was refused");
    }
    expect(result.compliant).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.alertBox.openPropPresent).toBe(true);
    expect(result.alertBox.openBoundToPendingKind).toBe(true);
    expect(result.clauses).toEqual({
      does: true,
      doesNot: true,
      liveRouteStatus: true,
    });
  });

  it("detects a missing AlertBox open prop on a non-compliant TSX fixture", () => {
    const compliantResult =
      inspectSuccessfulKnowledgeCardSource(COMPLIANT_FIXTURE);
    expect(compliantResult.alertBox.openBoundToPendingKind).toBe(true);

    const result = inspectSuccessfulKnowledgeCardSource(
      MISSING_ALERT_BOX_OPEN_FIXTURE,
    );
    expect(result.compliant).toBe(false);
    expect(result.alertBox.openPropPresent).toBe(false);
    expect(result.alertBox.openBoundToPendingKind).toBe(false);
    expect(result.violations.map((violation) => violation.code)).toEqual([
      "alert-box-missing-open-prop",
    ]);
  });

  it("detects permanently closed and unrelated AlertBox open props on non-compliant TSX fixtures", () => {
    const compliantResult =
      inspectSuccessfulKnowledgeCardSource(COMPLIANT_FIXTURE);
    expect(compliantResult.alertBox.openBoundToPendingKind).toBe(true);

    for (const source of [
      PERMANENTLY_CLOSED_ALERT_BOX_FIXTURE,
      UNRELATED_ALERT_BOX_OPEN_FIXTURE,
    ]) {
      const result = inspectSuccessfulKnowledgeCardSource(source);
      expect(result.compliant).toBe(false);
      expect(result.alertBox.openPropPresent).toBe(true);
      expect(result.alertBox.openBoundToPendingKind).toBe(false);
      expect(result.violations.map((violation) => violation.code)).toEqual([
        "alert-box-open-not-bound-to-pending-kind",
      ]);
    }
  });

  it("detects direct onDisposition call in Button onClick on a non-compliant TSX fixture", () => {
    const result = inspectKnowledgeCardSource(DIRECT_DISPOSITION_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("non-compliant fixture was refused");
    }
    expect(result.compliant).toBe(false);
    expect(result.violations.map((violation) => violation.code)).toContain(
      "button-onclick-calls-on-disposition",
    );
    expect(result.buttons.callsOnDispositionDirectly).toBe(true);
  });

  it("detects missing live-route clause in AlertBox body on a non-compliant TSX fixture", () => {
    const result = inspectKnowledgeCardSource(MISSING_LIVE_ROUTE_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("non-compliant fixture was refused");
    }
    expect(result.compliant).toBe(false);
    expect(result.clauses).toEqual({
      does: true,
      doesNot: true,
      liveRouteStatus: false,
    });
    expect(result.violations.map((violation) => violation.code)).toContain(
      "missing-live-route-clause",
    );
  });

  it("detects missing action-does clause in AlertBox body on a non-compliant TSX fixture", () => {
    const result = inspectKnowledgeCardSource(MISSING_DOES_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("non-compliant fixture was refused");
    }
    expect(result.compliant).toBe(false);
    expect(result.clauses.does).toBe(false);
    expect(result.violations.map((violation) => violation.code)).toContain(
      "missing-confirmation-does-clause",
    );
  });

  it("detects missing action-does-not clause in AlertBox body on a non-compliant TSX fixture", () => {
    const result = inspectKnowledgeCardSource(MISSING_DOES_NOT_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("non-compliant fixture was refused");
    }
    expect(result.compliant).toBe(false);
    expect(result.clauses.doesNot).toBe(false);
    expect(result.violations.map((violation) => violation.code)).toContain(
      "missing-confirmation-does-not-clause",
    );
  });

  it("checks every AlertBox confirmation body on a multi-AlertBox fixture", () => {
    const result = inspectKnowledgeCardSource(MULTIPLE_ALERT_BOX_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("non-compliant fixture was refused");
    }
    expect(result.compliant).toBe(false);
    expect(result.clauses.liveRouteStatus).toBe(false);
    expect(result.violations.map((violation) => violation.code)).toContain(
      "missing-live-route-clause",
    );
  });

  it("rejects a contradictory action-does-not clause on a non-compliant TSX fixture", () => {
    const result = inspectKnowledgeCardSource(CONTRADICTORY_DOES_NOT_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("non-compliant fixture was refused");
    }
    expect(result.compliant).toBe(false);
    expect(result.clauses.doesNot).toBe(false);
    expect(result.violations.map((violation) => violation.code)).toContain(
      "missing-confirmation-does-not-clause",
    );
  });

  it("rejects a live-route phrase that does not state route existence on a non-compliant TSX fixture", () => {
    const result = inspectKnowledgeCardSource(NON_STATUS_LIVE_ROUTE_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("non-compliant fixture was refused");
    }
    expect(result.compliant).toBe(false);
    expect(result.clauses.liveRouteStatus).toBe(false);
    expect(result.violations.map((violation) => violation.code)).toContain(
      "missing-live-route-clause",
    );
  });

  it("candidate-card.tsx buttons set pendingKind for AlertBox without calling onDisposition directly", () => {
    const source = readBoundedSource(CANDIDATE_CARD_PATH);
    expect(source.ok).toBe(true);
    if (!source.ok) {
      throw new Error("candidate-card.tsx could not be read");
    }

    const result = inspectKnowledgeCardSource(source.source);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("candidate-card.tsx could not be inspected");
    }

    expect(result.buttons.total).toBeGreaterThan(0);
    expect(result.buttons.allSetPendingKind).toBe(true);
    expect(result.buttons.callsOnDispositionDirectly).toBe(false);
    expect(result.alertBox.present).toBe(true);
    expect(result.alertBox.openPropPresent).toBe(true);
    expect(result.alertBox.openBoundToPendingKind).toBe(true);
    expect(result.alertBox.onConfirmCallsOnDisposition).toBe(true);
    expect(result.violations.map((violation) => violation.code)).not.toContain(
      "button-onclick-calls-on-disposition",
    );
    expect(result.violations.map((violation) => violation.code)).not.toContain(
      "button-onclick-missing-set-pending-kind",
    );
  });

  it("candidate-card.tsx AlertBox body states what confirmation does and does not do, and analyzer reports the missing live-route clause", () => {
    const source = readBoundedSource(CANDIDATE_CARD_PATH);
    expect(source.ok).toBe(true);
    if (!source.ok) {
      throw new Error("candidate-card.tsx could not be read");
    }

    const result = inspectKnowledgeCardSource({
      fileName: "candidate-card.tsx",
      source: source.source,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("candidate-card.tsx could not be inspected");
    }

    expect(result.clauses).toEqual({
      does: true,
      doesNot: true,
      liveRouteStatus: false,
    });
    expect(result.compliant).toBe(false);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({
      code: "missing-live-route-clause",
      location: "candidate-card.tsx:173-175",
      line: 173,
      endLine: 175,
    });
  });

  it("detects buttons, AlertBox, and onClick actions in a read-only fixture", () => {
    const result = inspectReadOnlyCardSource(READ_ONLY_VIOLATION_FIXTURE);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("non-compliant read-only fixture was refused");
    }
    expect(result.mutatingSurfaces).toEqual(
      expect.arrayContaining([
        "<Button>",
        "<IconButton>",
        "<AlertBox>",
        "onClick",
      ]),
    );
    expect(result.violations.map((violation) => violation.code)).toEqual(
      expect.arrayContaining([
        "read-only-button",
        "read-only-icon-button",
        "read-only-alert-box",
        "read-only-onclick",
      ]),
    );
  });

  it("keepers-table-card.tsx has no mutating buttons or onClick handlers", () => {
    const source = readBoundedSource(KEEPERS_TABLE_CARD_PATH);
    expect(source.ok).toBe(true);
    if (!source.ok) {
      throw new Error("keepers-table-card.tsx could not be read");
    }

    const result = inspectReadOnlyCardSource(source.source);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("keepers-table-card.tsx could not be inspected");
    }

    expect(result.mutatingSurfaces).toEqual([]);
    expect(result.violations).toEqual([]);
  });
});
