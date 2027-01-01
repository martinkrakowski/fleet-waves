// @generated outbound contract scaffold — refined for lane DTP (merge policy).
/**
 * MergePolicyPort: read the installation's `policy.merge.repos` and `policy.daemon` sections,
 * normalized, with their `policyRevision`. The types below are a structural subset of
 * `@fleet/installation`'s `MergePolicyRead`, so work-execution stays free of a dependency on that
 * package (the `AutoMergeSettingsPort` / `AllowedSeatPort` pattern): `@fleet/work-execution` does
 * not list `@fleet/installation` in its manifest and infrastructure may import only `domain`,
 * `application` and `@fleet/shared`. The composition root binds the adapter's seam to
 * `@fleet/installation`.
 *
 * Rules every implementation keeps:
 * - The port is read-only: it never writes the installation.
 * - The answer is taken at the section's revision on every call, never cached; a changed file
 *   changes the next answer.
 * - An unreadable or invalid section answers `unknown`: never a default, never an empty registry
 *   presented as a success. An installation that configures no merge repository is a valid empty
 *   configuration and answers `known` with zero repositories.
 * - `reason` is a code, never text: no path, file name, error message or configured value.
 */

export type MergePolicyVetoMode = 'off' | 'shadow' | 'live';

export type MergePolicyLandAdoptionMode = 'off' | 'shadow' | 'live';

export type MergePolicyRuleName = 'identity' | 'size' | 'description' | 'docs' | 'base-overlap' | 'checks';

export type MergePolicyRuleMode = 'off' | 'shadow' | 'enforce';

export type MergePolicyRules = Readonly<Partial<Record<MergePolicyRuleName, MergePolicyRuleMode>>>;

export interface MergePolicyRepository {
  readonly owner: string;
  readonly repo: string;
  /** `<owner>/<repo>`. */
  readonly repositoryKey: string;
  readonly projectId: string;
  readonly shadow: boolean;
  readonly unattended: boolean;
  readonly requiredContexts: readonly string[];
  readonly updateBranch: boolean;
  /** Null means none. */
  readonly macosProcedure: string | null;
  readonly maxAttempts: number;
  readonly checksGraceMinutes: number;
  /** EV1b: null means none; present only when the resolved source carries the key. */
  readonly premergePosterLogin?: string | null;
  /** F223B-B2: present only when the resolved source carries the key; absent means off. */
  readonly landAdoption?: MergePolicyLandAdoptionMode;
  /**
   * Present only when the resolved source carries the key. Only written rule names are handed
   * on: a rule left out has no mode here and reads as `off`, a permissive default with no
   * effect until a rule reads this setting. Before any rule consumes `mergeRules`, decide
   * whether omission should stay `off` or fail closed; never inherit `off` silently.
   *
   * A setting that is not plain data (a Proxy, an accessor, a non-object) makes the whole merge
   * policy unknown, never a policy that carries no rule.
   */
  readonly mergeRules?: MergePolicyRules;
  /** The app that must post each named required check. Present only when the source carries the key. */
  readonly requiredContextApps?: Readonly<Record<string, string>>;
  readonly veto: { readonly mode: MergePolicyVetoMode; readonly holdConfidence: number };
}

export interface MergePolicyDaemonSettings {
  readonly intervalSeconds: number;
  readonly budgetSeconds: number;
  readonly settleSeconds: number;
  /** The effective chain-refresh mode: `shadow`, `off` or `invalid` (CO8a); never `live`. */
  readonly chainRefresh: 'shadow' | 'off' | 'invalid';
  /** PT1a: `policy.daemon.stallAfterMinutes` (1..1440); absent on a source resolved before PT1a. */
  readonly stallAfterMinutes?: number;
  /** PT1b1: `policy.daemon.autoResumeMax` (0..32); absent on a source resolved before PT1b1. */
  readonly autoResumeMax?: number;
  /** Only `live` opts in to settling the merge queue after a completed merge pass; absent means off. */
  readonly settleMergeQueue?: 'live';
}

/** What the installation seam hands the adapter; the adapter re-validates it before trusting it. */
export type MergePolicySource =
  | {
      readonly outcome: 'resolved';
      readonly policyRevision: string;
      readonly repositories: readonly MergePolicyRepository[];
      readonly daemon: MergePolicyDaemonSettings;
    }
  | { readonly outcome: 'invalid'; readonly reason: string };

export type MergePolicyAnswer =
  | {
      readonly outcome: 'known';
      readonly policyRevision: string;
      readonly repositories: readonly MergePolicyRepository[];
      readonly daemon: MergePolicyDaemonSettings;
    }
  | {
      readonly outcome: 'unknown';
      readonly reason: 'installation-unreadable' | 'policy-invalid' | 'installation-invalid';
    };

export interface MergePolicyPort {
  readMergePolicy(): Promise<MergePolicyAnswer>;
}
