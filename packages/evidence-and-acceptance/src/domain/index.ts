// Hand-written barrel (no @generated marker: sync preserves it).
//
// MAX_FINDING_SUMMARY_LENGTH is exported by two domain modules with different
// budgets: the finding-cause classifier's summary budget (16384, per the CR4a
// brief) and the review-answer schema's per-finding summary limit (300,
// unchanged from origin/main). A generated star-export barrel cannot carry
// both (TS2308), so the explicit re-export below names the classifier's
// budget as the barrel's MAX_FINDING_SUMMARY_LENGTH; the review-answer
// schema's limit keeps its module-direct consumers (all of them import from
// './review-answer-schema.js' directly).

export { MAX_FINDING_SUMMARY_LENGTH } from "./finding-causes.js";

export * from "./acceptance-blockers.js";
export * from "./assessment-id.js";
export * from "./check-coverage.js";
export * from "./entities/index.js";
export * from "./evidence-bundle.js";
export * from "./evidence-bundle-manifest.js";
export * from "./evidence-records.js";
export * from "./failing-file.js";
export * from "./finding-causes.js";
export * from "./finding-citations.js";
export * from "./json-duplicate-keys.js";
export * from "./placeholder-evidence.js";
export * from "./review-answer-schema.js";
export * from "./review-selection.js";
export * from "./review-stream-grammar.js";
export * from "./untrusted-input.js";
export * from "./value-objects/index.js";
