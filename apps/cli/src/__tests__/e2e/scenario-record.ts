/**
 * What the fixtures tell the scenario time limits (`vitest.config.e2e-watch.ts`): the lines a
 * scenario's commands print, and the fixture directories by which its daemons are recognised.
 * Nothing listens in a run without those limits, and then both calls do nothing.
 */
interface ScenarioRecorder {
  readonly line: (text: string) => void;
  readonly directory: (dir: string) => void;
}

const recorder = (globalThis as { fleetE2eRecord?: ScenarioRecorder }).fleetE2eRecord;

export function recordScenarioLine(text: string): void {
  recorder?.line(text);
}

export function recordFixtureDirectory(dir: string): void {
  recorder?.directory(dir);
}
