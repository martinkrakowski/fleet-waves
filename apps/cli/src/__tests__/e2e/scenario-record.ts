/**
 * Tells the scenario time limits (`vitest.config.e2e-watch.ts`) a fixture's directory, by which they
 * recognise its daemons. Nothing listens in a run without those limits, and then it does nothing.
 */
interface ScenarioRecorder {
  readonly directory: (dir: string) => void;
}

export function recordFixtureDirectory(dir: string): void {
  (globalThis as { fleetE2eRecord?: ScenarioRecorder }).fleetE2eRecord?.directory(dir);
}
