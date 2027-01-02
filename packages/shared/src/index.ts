export {
  SECRET_PATTERNS,
  SECRET_PATTERN_NAMES,
  containsSecretShape,
  findSecretShapeLines,
  namedSecretPatterns,
  LANE_DIFF_SECRET_PATTERNS,
  normaliseForScreen,
} from './secret-patterns.js';

export type { NamedSecretPattern } from './secret-patterns.js';

export type {
  QuestionKind,
  YesNoQuestion,
  ChoiceQuestion,
  ScoreQuestion,
  DecisionQuestion,
  YesNoAnswer,
  ChoiceAnswer,
  ScoreAnswer,
  DecisionAnswer,
  JevWireQuestion,
} from './decisions/types.js';
export { toJevQuestion } from './decisions/types.js';

export {
  isValidIdOrModel,
  validateScoreAnswer,
  validateChoiceAnswer,
  validateYesNoAnswer,
} from './decisions/validators.js';
export type {
  DecisionValidation,
  DecisionValidationOk,
  DecisionValidationInvalid,
} from './decisions/validators.js';

export { buildDecisionState } from './decisions/state.js';
export type {
  DecisionStateCaps,
  DecisionState,
  DecisionStateOk,
  DecisionStateRefused,
} from './decisions/state.js';

export type { DecisionCallReceipt } from './decisions/receipt.js';

export { budgetAllows } from './decisions/budget.js';
export type { BudgetInput, BudgetDecision } from './decisions/budget.js';

export { postJevDecision } from './decisions/client.js';
export type {
  JevDecisionClientRequest,
  JevDecisionClientResult,
  JevDecisionReceipt,
} from './decisions/client.js';

export { isValidHostName } from './host-name.js';

export { parseIsoInstantMs } from './iso-instant.js';

export { SEAT_BILLINGS, billingOf } from './billing.js';
export type { SeatBilling } from './billing.js';

export { isSafeSshHost } from './ssh-host.js';

export { readPlainRecord, readOwnStringDataProperties, listOwnStringKeys } from './plain-record.js';
export type {
  OwnStringDataRead,
  PlainFieldSchema,
  PlainRecordSchema,
  PlainRecordFailureReason,
  PlainRecordRead,
} from './plain-record.js';
export { MAX_SCHEMA_FIELDS, MAX_DEPTH } from './plain-record.js';

export { snapshotPlainData, DEFAULT_PLAIN_DATA_LIMITS } from './plain-data-snapshot.js';
export type {
  IsProxy,
  PlainDataLimits,
  PlainDataRefusalReason,
  PlainDataSnapshot,
} from './plain-data-snapshot.js';

export { ADVERSARIAL_CORPUS, runAdversarialCorpus } from './adversarial-corpus.js';
export type { AdversarialCorpusCategory, AdversarialCorpusEntry } from './adversarial-corpus.js';

export {
  createCodec,
  InvalidCodecSchemaError,
  MAX_SCHEMA_NODES,
  MAX_PATTERN_LENGTH,
  MAX_SCHEMA_ENUM_VALUES,
  MAX_SCHEMA_ENUM_VALUES_TOTAL,
  MAX_SCHEMA_STRING_LENGTH,
} from './codec.js';
export type {
  Codec,
  CodecEnv,
  CodecFields,
  CodecSchema,
  CodecSchemaRefusalReason,
  DecodeRefusalReason,
  DecodeResult,
  InferSchema,
  ObjectSchema,
  ArraySchema,
  OptionalField,
  RootCodecSchema,
  StringSchema,
  NumberSchema,
  BooleanSchema,
  LiteralSchema,
  EnumSchema,
  Validated,
} from './codec.js';

export { decodeJsonDocument, DEFAULT_MAX_JSON_BYTES } from './decoded-json-read.js';
export type {
  DecodedJsonResult,
  DecodedJsonRefusalReason,
  DecodeJsonDocumentOptions,
} from './decoded-json-read.js';

export { repositoryKey, sameRepository, sameRepositoryRef, repositorySpellings } from './repository-alias.js';

export {
  matchesWildcard,
  wildcardMatcher,
  foldWildcardCase,
  wildcardWorkWithinLimit,
  WILDCARD_WORK_LIMIT,
} from './wildcard-match.js';
export type { WildcardOptions } from './wildcard-match.js';

export { BOARD_SOURCES, isOldReading } from './board-sources.js';
export type { BoardSource } from './board-sources.js';
