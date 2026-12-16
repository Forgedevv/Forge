/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { ServiceError } from '../http.js';
import {
  assertAnnotations,
  assertForgeScriptName,
  customHost,
  cutAnnotations,
  isForgeScriptName,
  isPreviewHostFor,
  isPreviewOf,
  jobAnnotations,
  MAX_TAG_LENGTH,
  modeAnnotations,
  newPreviewScript,
  newPreviewSuffix,
  parseVersionMessage,
  previewHost,
  previewScript,
  previewSlugOf,
  siteHost,
  siteScript,
  siteSlugOf,
  STUB_ANNOTATIONS,
  workersDevHostOf,
} from './names.js';

const JOB = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001';
const LAUNCHPAD = 'bbbbbbbb-cccc-4ddd-8eee-000000000002';
const SHA = '0123456789abcdef0123456789abcdef01234567';

function errorOf(fn: () => unknown): ServiceError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ServiceError) return err;
    throw new Error('expected a ServiceError', { cause: err });
  }
  throw new Error('expected an error');
}

describe('Worker names', () => {
  it('names the production and preview Workers of a launchpad', () => {
    expect(siteScript('moon')).toBe('lp-moon');
    expect(previewScript('moon', 'abcdefgh2345')).toBe('pv-moon-abcdefgh2345');
    const longest = previewScript('a'.repeat(32), 'a'.repeat(12));
    expect(longest).toHaveLength(48);
    expect(siteScript('a'.repeat(32))).toHaveLength(35);
  });

  it('refuses invalid slugs and suffixes with a typed Cloudflare error', () => {
    for (const slug of ['', 'ab', 'a'.repeat(33), 'Moon', 'moon--pad', '-moon', 'moon_pad']) {
      const err = errorOf(() => siteScript(slug));
      expect(err.service).toBe('cloudflare');
      expect(err.kind).toBe('invalid_input');
    }
    for (const suffix of [
      'abcdefgh234',
      'abcdefgh23456',
      'abcdefgh2341',
      'ABCDEFGH2345',
      'abcdefgh-345',
    ]) {
      expect(() => previewScript('moon', suffix)).toThrow(ServiceError);
    }
  });

  it('draws preview suffixes of 12 base32 characters from 60 random bits', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const suffix = newPreviewSuffix();
      expect(suffix).toMatch(/^[a-z2-7]{12}$/);
      seen.add(suffix);
    }
    expect(seen.size).toBe(200);
    // Each byte gives its low 5 bits: 0 -> a, 31 -> 7, 255 -> 7.
    expect(newPreviewSuffix(() => Uint8Array.from([0, 31, 255, 32, 1, 2, 3, 4, 5, 6, 7, 26]))).toBe(
      'a77abcdefgh2',
    );
    expect(() => newPreviewSuffix(() => new Uint8Array(4))).toThrow(ServiceError);
    expect(newPreviewScript('moon')).toMatch(/^pv-moon-[a-z2-7]{12}$/);
  });

  it('reads slugs back from names, exact forms only', () => {
    expect(siteSlugOf('lp-moon-pad')).toBe('moon-pad');
    expect(siteSlugOf('lp-Moon')).toBeNull();
    expect(siteSlugOf('lp-')).toBeNull();
    expect(siteSlugOf('pv-moon-abcdefgh2345')).toBeNull();
    expect(previewSlugOf('pv-moon-pad-abcdefgh2345')).toBe('moon-pad');
    expect(isPreviewOf('pv-moon-pad-abcdefgh2345', 'moon')).toBe(false);
    expect(isPreviewOf('pv-moon-pad-abcdefgh2345', 'moon-pad')).toBe(true);
    expect(isForgeScriptName('lp-moon')).toBe(true);
    expect(isForgeScriptName('pv-moon-abcdefgh2345')).toBe(true);
    for (const other of ['forge-examples', 'lp-moon/../x', 'pv-moon', 'lp-moon.x', '', 42]) {
      expect(isForgeScriptName(other)).toBe(false);
    }
    expect(() => assertForgeScriptName('forge-examples')).toThrow(/not a FORGE site or preview/);
  });

  it('composes the hosts like wrangler does', () => {
    expect(siteHost('moon', 'forgesites')).toBe('lp-moon.forgesites.workers.dev');
    expect(previewHost('moon', 'abcdefgh2345', 'forgesites')).toBe(
      'pv-moon-abcdefgh2345.forgesites.workers.dev',
    );
    expect(workersDevHostOf('lp-moon', 'forgesites')).toBe('lp-moon.forgesites.workers.dev');
    expect(customHost('moon', 'forge-sites.app')).toBe('moon.forge-sites.app');
    expect(() => siteHost('moon', 'xn--abc')).toThrow(ServiceError);
    expect(() => workersDevHostOf('other', 'forgesites')).toThrow(ServiceError);
    expect(() => customHost('moon', 'x.workers.dev')).toThrow(ServiceError);
    expect(
      isPreviewHostFor('pv-moon-abcdefgh2345.forgesites.workers.dev', 'moon', 'forgesites'),
    ).toBe(true);
    expect(isPreviewHostFor('pv-moon-abcdefgh2345.other.workers.dev', 'moon', 'forgesites')).toBe(
      false,
    );
  });
});

describe('version annotations', () => {
  it('writes the job, mode, cut and stub annotations', () => {
    expect(jobAnnotations(JOB, SHA)).toEqual({
      'workers/message': `forge1:${JOB}:${SHA}`,
      'workers/tag': SHA.slice(0, 12),
    });
    expect(jobAnnotations(JOB, SHA)['workers/message']).toHaveLength(84);
    expect(modeAnnotations('sleeping', SHA)).toEqual({
      'workers/message': `forge1:mode-sleeping:${SHA}`,
      'workers/tag': SHA.slice(0, 12),
    });
    expect(cutAnnotations(LAUNCHPAD)).toEqual({
      'workers/message': `forge1:cut:${LAUNCHPAD}`,
      'workers/tag': 'forge-cut',
    });
    expect(() => assertAnnotations(STUB_ANNOTATIONS)).not.toThrow();
  });

  it('refuses invalid ids and commits', () => {
    expect(() => jobAnnotations('job-1', SHA)).toThrow(/invalid job id/);
    expect(() => jobAnnotations(JOB, SHA.toUpperCase())).toThrow(/invalid commit sha/);
    expect(() => jobAnnotations(JOB, SHA.slice(0, 12))).toThrow(/invalid commit sha/);
    expect(() => cutAnnotations('x')).toThrow(/invalid launchpad id/);
    expect(() => modeAnnotations('disabled' as never, SHA)).toThrow(/invalid site mode/);
  });

  it('parses only the exact forms the builder writes', () => {
    expect(parseVersionMessage(`forge1:${JOB}:${SHA}`)).toEqual({
      kind: 'job',
      jobId: JOB,
      sha: SHA,
    });
    expect(parseVersionMessage(`forge1:mode-live:${SHA}`)).toEqual({
      kind: 'mode',
      mode: 'live',
      sha: SHA,
    });
    expect(parseVersionMessage(`forge1:cut:${LAUNCHPAD}`)).toEqual({
      kind: 'cut',
      launchpadId: LAUNCHPAD,
    });
    expect(parseVersionMessage('forge1:stub')).toEqual({ kind: 'stub' });
    for (const other of [
      `forge1:${JOB}:${SHA} `,
      `forge2:${JOB}:${SHA}`,
      `forge1:${JOB.toUpperCase()}:${SHA}`,
      `forge1:------------------------------------:${SHA}`,
      `forge1:mode-disabled:${SHA}`,
      `forge1:cut:${LAUNCHPAD}:x`,
      'deployed by hand',
      undefined,
    ]) {
      expect(parseVersionMessage(other)).toBeNull();
    }
  });

  it('checks keys, lengths and characters before anything is sent', () => {
    expect(() => assertAnnotations({ 'forge/job': 'x' })).toThrow(/annotation not allowed/);
    expect(() => assertAnnotations({ 'workers/tag': 'a'.repeat(MAX_TAG_LENGTH) })).not.toThrow();
    expect(() => assertAnnotations({ 'workers/tag': 'a'.repeat(MAX_TAG_LENGTH + 1) })).toThrow(
      /longer than 100/,
    );
    expect(() => assertAnnotations({ 'workers/message': 'a'.repeat(1_001) })).toThrow(
      /longer than/,
    );
    expect(() => assertAnnotations({ 'workers/message': 'line\nbreak' })).toThrow(/invalid/);
    expect(() => assertAnnotations({ 'workers/message': '' })).toThrow(/invalid/);
  });
});
