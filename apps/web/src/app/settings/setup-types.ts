// Types of the setup-mode browser client. They follow the answers of the six
// setup API routes as the web proxy forwards them. The web app does not depend
// on the packages that produce those answers, so the shapes are declared here.

/** The six operations the setup proxy serves. */
export type SetupOperationName =
  | "state"
  | "detect"
  | "recommend"
  | "validate"
  | "write"
  | "doctor";

/** The five operations that answer with one JSON document. */
export type SetupCallName = Exclude<SetupOperationName, "doctor">;

/** The installation file on disk; its contents are never part of the answer. */
export type SetupState = {
  readonly exists: boolean;
  readonly schemaVersion: number | null;
  /** The file hash, or `absent` when there is no file. */
  readonly hash: string;
  readonly profile: "single" | "multi" | null;
  readonly valid: boolean;
  /** Loader messages; present only when an existing file is not valid. */
  readonly errors?: readonly string[];
};

export type SetupSignIn = "signed-in" | "signed-out" | "unknown";

export type SetupToolId = "claude-code" | "opencode" | "grok" | "agy";

export type SetupToolModel = {
  readonly id: string;
  readonly variants?: readonly string[];
};

export type SetupModelList =
  | "unknown"
  | readonly SetupToolModel[]
  | { readonly source: "fallback"; readonly models: readonly SetupToolModel[] };

export type SetupDetection = {
  readonly platform: string;
  readonly cwd: string;
  readonly platformTools: readonly {
    readonly name: string;
    readonly present: boolean;
    readonly version?: string;
  }[];
  readonly enabledTools: readonly {
    readonly id: SetupToolId;
    readonly installed: boolean;
    readonly detectOutput: string;
    readonly signIn: SetupSignIn;
    readonly models: SetupModelList;
  }[];
};

export type SetupSeatRole = "implementer" | "reviewer" | "high-risk-reviewer";

export type SetupSeat = {
  readonly id: string;
  readonly tool: string;
  readonly model: string;
  readonly variant?: string;
  readonly roles: readonly SetupSeatRole[];
  readonly costClass: "free" | "plan-quota" | "paid";
};

export type SetupChain = readonly { readonly seatId: string }[];

export type SetupRecommendation =
  | {
      readonly version: "1";
      readonly outcome: "catalogue";
      readonly seats: readonly SetupSeat[];
      readonly chains: {
        readonly implementer?: SetupChain;
        readonly reviewer?: SetupChain;
        readonly "high-risk-reviewer"?: SetupChain;
        readonly fix?: SetupChain;
      };
      readonly reasons: Readonly<Record<string, string>>;
      readonly skipped: readonly string[];
    }
  | {
      readonly version: "1";
      readonly outcome: "no-valid-catalogue";
      readonly reasons: readonly string[];
      readonly skipped: readonly string[];
    };

export type SetupValidation = {
  readonly ok: boolean;
  readonly errors: readonly string[];
  /** Lines only in the current file, and lines only in the candidate. */
  readonly diff: { readonly removed: readonly string[]; readonly added: readonly string[] };
  readonly currentHash: string;
};

export type SetupWrite = {
  readonly status: "written";
  readonly file: string;
  readonly hash: string;
};

/**
 * One line of the doctor report. A successful result means that every line
 * received was good, not that the report is complete: the stream can end early
 * on a line boundary.
 */
export type SetupDoctorLine = {
  readonly scope:
    | "installation"
    | "host"
    | "tool"
    | "seat"
    | "credential"
    | "runner-binary"
    | "gh-binary"
    | "state";
  readonly subject: string;
  readonly check: string;
  readonly status: "PASS" | "FAIL" | "UNKNOWN";
  readonly detail: string;
};

/** The answer of each non-stream operation. */
export type SetupAnswers = {
  readonly state: SetupState;
  readonly detect: SetupDetection;
  readonly recommend: SetupRecommendation;
  readonly validate: SetupValidation;
  readonly write: SetupWrite;
};

/** The unsaved installation, kept in this browser tab. It is not a record. */
export type SetupDraft = {
  readonly baseHash: string;
  readonly candidate: Readonly<Record<string, unknown>>;
  readonly updatedAtIso: string;
};

export type SetupStepProps = {
  readonly draft: SetupDraft;
  readonly detection: SetupDetection | null;
  readonly onChange: (draft: SetupDraft) => void;
};

export type SetupFailureReason =
  | "already-open"
  | "conflict"
  | "invalid"
  | "malformed"
  | "missing-session"
  | "not-setup-mode"
  | "refused"
  | "server-error"
  | "session-expired"
  | "storage-unavailable"
  | "unauthorized"
  | "unreachable";

/** What the write route says about a write it refused. */
export type SetupWriteRefusal = {
  readonly reason: "changed" | "locked" | "invalid" | "unreadable" | "write-failed";
  /** The hash the file holds now, `absent`, or `unknown` when it was not read. */
  readonly currentHash: string;
  readonly errors: readonly string[];
};

export type SetupResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly reason: SetupFailureReason;
      /** Present only for a refused write whose answer could be read. */
      readonly detail?: SetupWriteRefusal;
    };
