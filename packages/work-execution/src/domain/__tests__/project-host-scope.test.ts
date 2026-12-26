import { describe, expect, it } from 'vitest';

import { containerPathMatches, hostServesProject, noProjectHostDetail } from '../project-host-scope.js';

const PROJECT_ID = 'project-example-1';
const DIGEST = '0123456789abcdef'.repeat(2);

const platform = (cloneHosts: readonly string[]) => ({ projectId: PROJECT_ID, platform: true, cloneHosts });
const other = (cloneHosts: readonly string[]) => ({ projectId: PROJECT_ID, platform: false, cloneHosts });

const AGY = { name: 'lane-agy', kind: 'agy' };
const OPENCODE = { name: 'lane-example', kind: 'opencode' };

describe('hostServesProject', () => {
  it('an agy host serves a platform project only when the profile lists that host', () => {
    for (const host of [AGY, { ...AGY, projects: [PROJECT_ID] }]) {
      expect(hostServesProject(host, platform([]))).toBe(false);
      expect(hostServesProject(host, platform(['lane-example']))).toBe(false);
      expect(hostServesProject(host, platform(['lane-agy']))).toBe(true);
    }
  });

  it('an agy host never takes the single opencode host exception', () => {
    expect(hostServesProject(AGY, other([]), true)).toBe(false);
    expect(hostServesProject(AGY, other(['lane-agy']), true)).toBe(false);
  });

  it('an opencode host keeps the platform and single-host rules', () => {
    expect(hostServesProject(OPENCODE, platform([]))).toBe(true);
    expect(hostServesProject(OPENCODE, other([]))).toBe(false);
    expect(hostServesProject(OPENCODE, other([]), true)).toBe(true);
    const declared = { ...OPENCODE, projects: [PROJECT_ID] };
    expect(hostServesProject(declared, platform([]))).toBe(false);
    expect(hostServesProject(declared, other(['lane-example']))).toBe(true);
    expect(hostServesProject({ ...OPENCODE, projects: [] }, platform(['lane-example']), true)).toBe(false);
  });
});

describe('noProjectHostDetail', () => {
  it('names an agy host that needs a clone entry', () => {
    const detail = noProjectHostDetail(PROJECT_ID);
    expect(detail).toContain(`no lane-runner host serves project '${PROJECT_ID}'`);
    expect(detail).toContain('host whose opencode server can see its clone');
    expect(detail).toContain('an agy host serves the project only when the profile has a clone entry for it');
  });
});

describe('containerPathMatches', () => {
  it('containerPathMatches accepts only one digest directly under a normalised root', () => {
    expect(containerPathMatches('/srv/lanes', `/srv/lanes/${DIGEST}`)).toBe(true);
    // 512 characters of root, a separator and the digest: the longest accepted path.
    const longest = `/${'a'.repeat(511)}`;
    expect(containerPathMatches(longest, `${longest}/${DIGEST}`)).toBe(true);

    const tooLong = `${longest}a`;
    expect(`${tooLong}/${DIGEST}`).toHaveLength(546);
    expect(containerPathMatches(tooLong, `${tooLong}/${DIGEST}`)).toBe(false);

    for (const root of ['srv/lanes', '', '/', '/srv/lanes/', '/srv//lanes', '/srv/../lanes', '/srv/./lanes', '/srv/lanes/..', '/srv/\0lanes', '/srv/lanes\n', '/srv/\u007flanes']) {
      expect(containerPathMatches(root, `${root}/${DIGEST}`), root).toBe(false);
    }
    for (const path of [
      `/srv/lanes/${DIGEST.slice(1)}`,
      `/srv/lanes/${DIGEST}${DIGEST.slice(1)}`,
      `/srv/lanes/${DIGEST}${DIGEST}`,
      `/srv/lanes/${DIGEST.toUpperCase()}`,
      `/srv/lanes/${DIGEST}/x`,
      `/srv/lanes/x/${DIGEST}`,
      `/srv/lanes/${DIGEST}/`,
      `/srv/lanes/${DIGEST}\n`,
      `/srv/other/${DIGEST}`,
      `/srv/lanes-2/${DIGEST}`,
      `/srv/lanes${DIGEST}`,
    ]) {
      expect(containerPathMatches('/srv/lanes', path), path).toBe(false);
    }
  });
});
