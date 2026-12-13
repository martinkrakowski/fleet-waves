/**
 * WorktreeRecreatePort (GCPARK1c): the workspace side of recreating a released
 * parked worktree before a resume or a fix round conducts on it. The shape is
 * GCPARK1b's `ResumeRecreateWorkspace`; every method is optional so an adapter
 * without one makes the recreate refuse `not-configured`. Each answer is a
 * typed outcome: `unknown` is never treated as success, and no method throws.
 */

import type { ResumeRecreateWorkspace } from '../../use-cases/resume-recreate-worktree.js';

export type WorktreeRecreatePort = ResumeRecreateWorkspace;
