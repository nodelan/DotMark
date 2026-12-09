import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const sourceDir = resolve(root, '.output/chrome-mv3');
const manifestPath = resolve(sourceDir, 'manifest.json');

if (!existsSync(manifestPath)) {
  console.error('[dotmark] Missing build output at .output/chrome-mv3. Run `npm run build` first.');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const version = typeof manifest?.version === 'string' ? manifest.version : 'unknown';

const targetArgIndex = process.argv.indexOf('--target');
const cliTarget = targetArgIndex >= 0 ? process.argv[targetArgIndex + 1] : undefined;
const rawTarget = (cliTarget || process.env.DOTMARK_UNPACKED_DIR || '').trim();

if (!rawTarget) {
  console.log(`[dotmark] Local build ready: v${version} (${sourceDir})`);
  console.log('[dotmark] Tip: If Chrome loads another folder, set DOTMARK_UNPACKED_DIR or pass --target <dir> to sync automatically.');
  process.exit(0);
}

const targetDir = resolve(rawTarget);
if (targetDir === sourceDir) {
  console.log(`[dotmark] Target matches build directory: v${version} (${sourceDir})`);
  process.exit(0);
}

mkdirSync(targetDir, { recursive: true });
execFileSync('rsync', ['-a', '--delete', `${sourceDir}/`, `${targetDir}/`], { stdio: 'inherit' });
console.log(`[dotmark] Synced v${version} -> ${targetDir}`);
console.log('[dotmark] Open DotMark Settings -> Diagnostics -> Check for updates -> Hot upgrade.');
