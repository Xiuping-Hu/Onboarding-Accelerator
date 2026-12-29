import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { crc32 } from 'node:zlib';

const assets = [
  'manifest.json',
  'popup.html',
  'popup.css',
  'popup.js',
  'draft.js',
  'draftContract.js',
  'platform.js',
  'picker.js',
];
const dist = new URL('dist/', import.meta.url);
const targets = ['chrome', 'edge'];
let stage = 'reading local assets';

// The same reviewed MV3 manifest runs on both Chromium targets.
function reviewManifest(manifest) {
  const allowed = [
    'manifest_version',
    'minimum_chrome_version',
    'name',
    'version',
    'description',
    'action',
    'incognito',
    'permissions',
    'content_security_policy',
  ];
  const policy = manifest.content_security_policy?.extension_pages
    ?.split(';')
    .map((value) => value.trim())
    .filter(Boolean)
    .sort();
  const directives = [
    "base-uri 'none'",
    "connect-src 'none'",
    "default-src 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
  ];
  if (
    Object.keys(manifest).some((key) => !allowed.includes(key)) ||
    manifest.manifest_version !== 3 ||
    manifest.minimum_chrome_version !== '106' ||
    typeof manifest.version !== 'string' ||
    !/^\d+(?:\.\d+){0,3}$/.test(manifest.version) ||
    manifest.action?.default_popup !== 'popup.html' ||
    Object.keys(manifest.action).some((key) => !['default_popup', 'default_title'].includes(key)) ||
    manifest.incognito !== 'not_allowed' ||
    !Array.isArray(manifest.permissions) ||
    !isDeepStrictEqual([...manifest.permissions].sort(), ['activeTab', 'scripting', 'storage']) ||
    !isDeepStrictEqual(policy, directives)
  )
    throw new Error('Unexpected manifest');
}

// Check the local entry points and static ES imports used by the popup.
function reviewReferences(files) {
  const html = files.get('popup.html').toString('utf8');
  const refs = [...html.matchAll(/\b(src|href)\s*=\s*["']([^"']+)["']/gi)]
    .map(([, key, value]) => key.toLowerCase() + '=' + value)
    .sort();
  if (!isDeepStrictEqual(refs, ['href=popup.css', 'src=popup.js']))
    throw new Error('Unexpected popup assets');
  const modules = new Set(['popup.js']);
  for (const name of modules) {
    const code = files.get(name).toString('utf8');
    for (const [, path] of code.matchAll(/\b(?:from|import)\s*["']([^"']+)["']/g)) {
      if (!path.startsWith('./') || !files.has(path.slice(2))) throw new Error('Missing module');
      modules.add(path.slice(2));
    }
  }
  if (assets.some((name) => name.endsWith('.js') && !modules.has(name))) {
    throw new Error('Unreferenced module');
  }
}

// Classic ZIP, stored entries. Fixed DOS date (1980-01-01) and order for reproducible builds.
function zip(files) {
  const entries = [];
  const directory = [];
  let offset = 0;
  for (const [name, data] of files) {
    const path = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(path.length, 26);
    entries.push(local, path, data);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    local.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    directory.push(record, path);
    offset += local.length + path.length + data.length;
  }
  const index = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...entries, index, end]);
}

async function build() {
  console.info('[extension] Checking local MV3 assets');
  const files = new Map();
  for (const asset of assets) {
    files.set(asset, await readFile(new URL('src/' + asset, import.meta.url)));
  }
  stage = 'checking manifest, permissions and privacy policy';
  const manifest = JSON.parse(files.get('manifest.json').toString('utf8'));
  reviewManifest(manifest);
  stage = 'checking popup references';
  reviewReferences(files);
  stage = 'checking the pinned workspace origin';
  const { WORKSPACE } = await import('./src/draft.js');

  stage = 'assembling the ZIP';
  const archive = zip(files);
  const digest = createHash('sha256').update(archive).digest('hex');
  console.info('[extension] v' + manifest.version, WORKSPACE, 'SHA-256', digest);
  // A stale file in either unpacked directory must block both outputs before any write.
  for (const name of targets) {
    stage = 'checking dist/' + name + ' for unexpected files';
    console.info('[extension]', name, 'checking unpacked directory');
    const dir = new URL(name + '/', dist);
    await mkdir(dir, { recursive: true });
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !files.has(entry.name)) {
        throw new Error('Unexpected unpacked files. Review dist/' + name + ' before rebuilding.');
      }
    }
  }
  for (const name of targets) {
    stage = 'writing dist/' + name;
    const dir = new URL(name + '/', dist);
    for (const [asset, data] of files) {
      await writeFile(new URL(asset, dir), data);
    }
    await writeFile(new URL(name + '.zip', dist), archive);
    console.info('[extension]', name, 'packaged', files.size, 'files in dist/' + name + '.zip');
  }
}

await build().catch(() => {
  // JSON, URL and filesystem errors can repeat raw input, including pasted fragments.
  console.error('[extension] Build failed while ' + stage + '.');
  process.exitCode = 1;
});
