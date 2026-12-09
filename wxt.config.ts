import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

const buildId = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

const icons = {
  16: 'icons/16.png',
  32: 'icons/32.png',
  48: 'icons/48.png',
  128: 'icons/128.png',
};

export default defineConfig({
  srcDir: 'src',
  publicDir: 'src/public',
  modules: ['@wxt-dev/module-react'],
  vite: () => ({
    plugins: [tailwindcss()],
    define: {
      __DOTMARK_BUILD_ID__: JSON.stringify(buildId),
    },
  }),
  hooks: {
    'build:publicAssets': (wxt, files) => {
      for (const name of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']) {
        files.push({ absoluteSrc: resolve(wxt.config.root, name), relativeDest: name });
      }
      for (const name of ['OFL-Noto-Sans-SC.txt', 'OFL-JetBrains-Mono.txt']) {
        files.push({ absoluteSrc: resolve(wxt.config.root, 'src/ui/assets', name), relativeDest: name });
      }
      const pkg = JSON.parse(readFileSync(resolve(wxt.config.root, 'package.json'), 'utf8')) as { version?: string };
      files.push({
        relativeDest: 'build-meta.json',
        contents: `${JSON.stringify({ version: pkg.version ?? '', buildId }, null, 2)}\n`,
      });
    },
  },
  manifest: {
    name: 'DotMark',
    description: 'Save and revisit your web pages in a local library.',
    minimum_chrome_version: '123',
    icons,
    action: { default_icon: icons },
    permissions: ['favicon', 'activeTab', 'alarms', 'contextMenus', 'scripting', 'sidePanel', 'storage', 'tabs'],
    optional_permissions: ['bookmarks'],
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    omnibox: { keyword: 'dm' },
    commands: {
      'toggle-side-panel': {
        suggested_key: { default: 'Alt+Q' },
        description: 'Open or close the DotMark side panel',
      },
      'save-current': {
        suggested_key: { default: 'Alt+1' },
        description: 'Save the current page',
      },
      'save-window': {
        suggested_key: { default: 'Alt+Shift+1' },
        description: 'Save all pages in the current window',
      },
    },
  },
});
