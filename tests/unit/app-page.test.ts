import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_PAGE_PERMISSIONS, appPage, isAppPage, permissionGranted } from '../../src/main/app-page';

describe('appPage', () => {
  it('is the built index.html, or the dev server only when not packaged', () => {
    const file = { kind: 'file', path: join('/app/out/main', '../renderer/index.html') };
    expect(appPage(false, {}, '/app/out/main')).toEqual(file);
    expect(appPage(false, { ELECTRON_RENDERER_URL: 'http://localhost:5173' }, '/app/out/main')).toEqual({ kind: 'url', url: 'http://localhost:5173' });
    expect(appPage(true, { ELECTRON_RENDERER_URL: 'http://localhost:5173' }, '/app/out/main')).toEqual(file);
  });

  it('gives the settings page beside the main page, built or from the dev server', () => {
    const file = { kind: 'file', path: join('/app/out/main', '../renderer/settings.html') };
    expect(appPage(false, {}, '/app/out/main', 'settings')).toEqual(file);
    expect(appPage(true, { ELECTRON_RENDERER_URL: 'http://localhost:5173' }, '/app/out/main', 'settings')).toEqual(file);
    for (const devUrl of ['http://localhost:5173', 'http://localhost:5173/']) {
      expect(appPage(false, { ELECTRON_RENDERER_URL: devUrl }, '/app/out/main', 'settings')).toEqual({
        kind: 'url',
        url: 'http://localhost:5173/settings.html',
      });
    }
    expect(appPage(false, {}, '/app/out/main', 'index')).toEqual(appPage(false, {}, '/app/out/main'));
  });

  it('tells the settings page and the main page apart', () => {
    const main = { kind: 'file', path: '/app/out/renderer/index.html' } as const;
    const settings = { kind: 'file', path: '/app/out/renderer/settings.html' } as const;
    expect(isAppPage(settings, 'file:///app/out/renderer/settings.html', 'darwin')).toBe(true);
    expect(isAppPage(settings, 'file:///app/out/renderer/index.html', 'darwin')).toBe(false);
    expect(isAppPage(main, 'file:///app/out/renderer/settings.html', 'darwin')).toBe(false);
  });
});

describe('isAppPage', () => {
  const page = { kind: 'file', path: '/app/out/renderer/index.html' } as const;

  it('accepts the page file, also with a query or fragment', () => {
    expect(isAppPage(page, 'file:///app/out/renderer/index.html', 'darwin')).toBe(true);
    expect(isAppPage(page, 'file:///app/out/renderer/index.html#x?y', 'darwin')).toBe(true);
    const odd = { kind: 'file', path: '/a b/ü/index.html' } as const;
    expect(isAppPage(odd, pathToFileURL(odd.path, { windows: false }).href, 'darwin')).toBe(true);
  });

  it('refuses other files, other schemes and garbage', () => {
    expect(isAppPage(page, 'file:///tmp/evil.html', 'darwin')).toBe(false);
    expect(isAppPage(page, 'file:///app/out/renderer/index.htm', 'darwin')).toBe(false);
    expect(isAppPage(page, 'https://example.com/app/out/renderer/index.html', 'darwin')).toBe(false);
    expect(isAppPage(page, 'about:blank', 'darwin')).toBe(false);
    expect(isAppPage(page, '', 'darwin')).toBe(false);
  });

  it('accepts the dev server page only: its origin and path', () => {
    const dev = { kind: 'url', url: 'http://localhost:5173' } as const;
    expect(isAppPage(dev, 'http://localhost:5173/', 'darwin')).toBe(true);
    expect(isAppPage(dev, 'http://localhost:5173/index.html', 'darwin')).toBe(true);
    expect(isAppPage(dev, 'http://localhost:5173/?x#y', 'darwin')).toBe(true);
    expect(isAppPage(dev, 'http://localhost:5174/', 'darwin')).toBe(false);
    expect(isAppPage(dev, 'http://localhost:5173/other.html', 'darwin')).toBe(false);
    expect(isAppPage(dev, 'file:///tmp/evil.html', 'darwin')).toBe(false);
  });

  it('tells the dev server\'s settings page and main page apart', () => {
    const env = { ELECTRON_RENDERER_URL: 'http://localhost:5173' };
    const main = appPage(false, env, '/app/out/main');
    const settings = appPage(false, env, '/app/out/main', 'settings');
    expect(isAppPage(settings, 'http://localhost:5173/settings.html', 'darwin')).toBe(true);
    expect(isAppPage(settings, 'http://localhost:5173/settings.html?x', 'darwin')).toBe(true);
    for (const url of ['http://localhost:5173/', 'http://localhost:5173/index.html', 'http://localhost:5173']) {
      expect(isAppPage(settings, url, 'darwin')).toBe(false);
      expect(isAppPage(main, url, 'darwin')).toBe(true);
    }
    expect(isAppPage(main, 'http://localhost:5173/settings.html', 'darwin')).toBe(false);
  });
});

describe('permissionGranted', () => {
  const page = { kind: 'file', path: '/app/out/renderer/index.html' } as const;

  it('grants nothing to a viewer page, a nested frame or an unknown requester', () => {
    for (const permission of ['media', 'geolocation', 'storage-access', 'clipboard-read', 'notifications']) {
      expect(permissionGranted(page, permission, 'https://example.com/')).toBe(false);
      expect(permissionGranted(page, permission, 'mindal-view://0123456789abcdef0123456789abcdef/tmp/page.html')).toBe(false);
      expect(permissionGranted(page, permission, 'about:blank')).toBe(false);
      expect(permissionGranted(page, permission, undefined)).toBe(false);
    }
  });

  it('grants the app page only what it needs (nothing so far)', () => {
    expect(APP_PAGE_PERMISSIONS.size).toBe(0);
    if (process.platform !== 'win32') expect(permissionGranted(page, 'media', 'file:///app/out/renderer/index.html')).toBe(false);
  });
});
