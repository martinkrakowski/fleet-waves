/**
 * AgyEditTransferPort is the outbound port that lends a home worktree's tree
 * to the agy host as a throwaway copy and brings the edits made there back.
 * The home worktree stays where it is: the copy holds one parentless commit of
 * its HEAD tree, and the edits return as a binary patch whose paths and modes
 * are checked on the home host before the patch is applied. Nothing is
 * committed, pushed or pulled.
 */

import type { LaneFolderRecord } from "../../../domain/execution-records.js";

/** One home worktree and the copy of it on the agy host. */
export interface AgyEditTransferRequest {
  /** Absolute root of the worktree on the home host. */
  readonly homeWorktreePath: string;
  /** What the attempt's record says the home folder is; absent when there is no record. */
  readonly laneFolder?: LaneFolderRecord["form"];
  /** Absolute path of the copy: one 32-hex name directly under the agy root. */
  readonly containerPath: string;
}

/** A collect also names the tree the copy was seeded with. */
export interface AgyEditCollectRequest extends AgyEditTransferRequest {
  readonly seedTree: string;
}

/** Names a copy on the agy host. */
export interface AgyEditCopyRequest {
  readonly containerPath: string;
}

/** Reason a seed was refused. */
export type AgyEditSeedRefusal =
  | "invalid-path"
  | "home-unreadable"
  | "home-dirty"
  | "destination-exists"
  | "brief-unreadable"
  | "bundle-too-large"
  | "bundle-rejected";

/** Reason a collect was refused; the home worktree and its index were not written. */
export type AgyEditCollectRefusal =
  | "invalid-path"
  | "home-unreadable"
  | "home-moved"
  | "forbidden-path"
  | "forbidden-mode"
  | "patch-too-large"
  | "apply-rejected"
  | "bundle-too-large"
  | "bundle-rejected";

/** A step whose outcome could not be read: never a refusal. */
export interface AgyEditUnknown {
  readonly status: "unknown";
  readonly reason: "timeout" | "max-buffer" | "spawn-error" | "transport";
  /** Set when the step that writes the home worktree was begun: it may hold the edits. */
  readonly homeMayBeWritten?: boolean;
}

export type AgyEditSeedResult =
  | { readonly status: "seeded"; readonly seedTree: string }
  | { readonly status: "refused"; readonly reason: AgyEditSeedRefusal }
  | AgyEditUnknown;

export type AgyEditCollectResult =
  | { readonly status: "applied" }
  | { readonly status: "no-edits" }
  | { readonly status: "refused"; readonly reason: AgyEditCollectRefusal }
  | AgyEditUnknown;

export type AgyEditDiscardResult =
  | { readonly status: "discarded" }
  | { readonly status: "refused"; readonly reason: "invalid-path" }
  | AgyEditUnknown;

export type AgyEditExistsResult =
  | { readonly status: "present" }
  | { readonly status: "absent" }
  | { readonly status: "refused"; readonly reason: "invalid-path" }
  | AgyEditUnknown;

export interface AgyEditTransferPort {
  /** Create the copy from the clean home worktree's HEAD tree and place the lane brief in it. */
  seed(request: AgyEditTransferRequest): Promise<AgyEditSeedResult>;
  /** Apply the copy's edits to the home worktree, without committing them. */
  collect(request: AgyEditCollectRequest): Promise<AgyEditCollectResult>;
  /** Remove the copy; a missing one is fine. */
  discard(request: AgyEditCopyRequest): Promise<AgyEditDiscardResult>;
  /** Whether anything is at the copy's path. */
  exists(request: AgyEditCopyRequest): Promise<AgyEditExistsResult>;
}
