/**
 * Cookies (SPEC-CLOUDFLARE section 6, review of CF-14): every client site and preview lives under
 * one registrable domain (`<sub>.workers.dev`; only `workers.dev` is a public suffix), so a cookie
 * written by one site with `Domain=<sub>.workers.dev` reaches all the others. Agent code may
 * neither read nor write cookies, by any path.
 */
import { describe, expect, it } from 'vitest';

import { scanComponent } from './test-helpers.js';

describe('cookies', () => {
  const refused: Record<string, string> = {
    'document.cookie assignment': `export const f = () => { document.cookie = 'a=1; Domain=forgesites.workers.dev'; };`,
    'compound assignment': `export const f = () => { document.cookie += 'a=1'; };`,
    'window.document.cookie': `export const f = () => { window.document.cookie = 'a=1'; };`,
    'globalThis.document.cookie': `export const f = () => { globalThis.document.cookie = 'a=1'; };`,
    'element access with a literal': `export const f = () => { document['cookie'] = 'a=1'; };`,
    'element access with a folded constant': `const K = 'cookie'; export const f = () => { document[K] = 'a=1'; };`,
    'ownerDocument of a node': `export const f = (el: HTMLElement) => { el.ownerDocument.cookie = 'a=1'; };`,
    'root node of a node': `export const f = (el: HTMLElement) => { (el.getRootNode() as Document).cookie = 'a=1'; };`,
    'destructuring assignment target': `export const f = () => { ({ c: document.cookie } = { c: 'a=1' }); };`,
    'read of document.cookie': `export const f = () => document.cookie.split(';');`,
    'Object.assign on the document': `export const f = () => Object.assign(document, { cookie: 'a=1' });`,
    'Cookie Store API set': `export const f = () => cookieStore.set('a', '1');`,
    'Cookie Store API delete': `export const f = () => cookieStore.delete('a');`,
    'Cookie Store API through window': `export const f = () => window.cookieStore.set('a', '1');`,
    'Cookie Store API by literal key': `export const f = () => window['cookieStore'].set('a', '1');`,
    'Cookie Store API passed as a value': `const store = cookieStore; export const f = () => store.set('a', '1');`,
  };
  for (const [name, source] of Object.entries(refused)) {
    it(`refuses ${name}`, () => {
      expect(scanComponent(source), source).toContain('cookie-access');
    });
  }

  it('refuses the paths that reach the cookie setter indirectly (other rules)', () => {
    for (const source of [
      `export const f = () => { const d = document; d.cookie = 'a=1'; };`,
      `export const f = () => Object.defineProperty(document, 'cookie', { value: 'a=1' });`,
      `export const f = () => Reflect.set(document, 'cookie', 'a=1');`,
      `export const f = (k: string) => { document[k] = 'a=1'; };`,
      `export const C = () => <meta httpEquiv="set-cookie" content="a=1" />;`,
    ]) {
      expect(scanComponent(source), source).not.toEqual([]);
    }
  });

  it('leaves code that only names cookies in text or in its own declarations alone', () => {
    for (const source of [
      `export const C = () => <p>We use no cookies.</p>;`,
      `export const label = 'Cookie policy';`,
      `export const f = (cookieStore: Map<string, string>) => cookieStore.size;`,
    ]) {
      expect(scanComponent(source), source).toEqual([]);
    }
  });
});
