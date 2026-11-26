/**
 * Neutral onboarding flow copy. Static and frozen: it takes no overrides and
 * no untrusted input, so every label is exactly the literal written here.
 */
export const ONBOARDING_FLOW_STEPS = Object.freeze({
  connectSource: 'connect source',
  pickRepositories: 'pick repositories',
  reviewProcedures: 'review procedures',
  confirm: 'confirm',
  dryRun: 'dry run',
} as const);

export type OnboardingFlowStep = keyof typeof ONBOARDING_FLOW_STEPS;
