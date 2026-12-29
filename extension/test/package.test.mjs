import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { URL } from 'node:url';
import { checkedArchive, files } from './archive.mjs';

const root = new URL('../', import.meta.url);
function runBuild(cwd) {
  return spawnSync(process.execPath, ['build.mjs'], { cwd, encoding: 'utf8' });
}

// Mutations run beneath a fresh test directory, never against the real packages or sources.
async function fixture(t) {
  const base = await realpath(root);
  const dir = await mkdtemp(join(base, 'package-test-'));
  t.after(async () => {
    const target = await realpath(dir);
    assert.equal(dirname(target), base);
    assert.match(basename(target), /^package-test-[a-zA-Z0-9]{6}$/);
    await rm(target, { recursive: true });
  });
  await mkdir(join(dir, 'src'));
  for (const file of ['build.mjs', ...files.map((name) => 'src/' + name)]) {
    await copyFile(join(base, file), join(dir, file));
  }
  return dir;
}

test('rejected Edge leftovers cannot leave a partially refreshed Chrome package', async (t) => {
  const dir = await fixture(t);
  await mkdir(join(dir, 'dist/edge'), { recursive: true });
  const old = join(dir, 'dist/chrome.zip');
  await writeFile(old, 'previous package');
  await writeFile(join(dir, 'dist/edge/previous-selection.txt'), 'sample text');
  const result = runBuild(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /edge/);
  assert.ok((await readFile(old, 'utf8')) === 'previous package', 'Chrome archive was overwritten');
});

test('bad manifest and invalid origin never echo pasted selection fragments in build logs', async (t) => {
  const dir = await fixture(t);
  const marker = '#onboarding-draft=synthetic-review-sample';
  const manifest = join(dir, 'src/manifest.json');
  const original = await readFile(manifest, 'utf8');
  const script = join(dir, 'src/draft.js');
  const source = await readFile(script, 'utf8');
  await writeFile(manifest, marker);
  const brokenJson = runBuild(dir);
  await writeFile(manifest, JSON.stringify({ ...JSON.parse(original), version: marker }));
  const brokenVersion = runBuild(dir);
  await writeFile(manifest, original);
  await writeFile(
    script,
    source.replace(/workspaceUrl\('[^']+'\)/, "workspaceUrl('" + marker + "')"),
  );
  const brokenOrigin = runBuild(dir);
  const results = [brokenJson, brokenVersion, brokenOrigin];
  assert.deepEqual(
    results.map((result) =>
      /#onboardin|synthetic-review-sample/.test(result.stdout + result.stderr),
    ),
    [false, false, false],
  );
  assert.deepEqual(
    results.map((result) => result.status),
    [1, 1, 1],
  );
  for (const result of results) assert.match(result.stderr, /Build failed/);
});

test('reject private-access drift and dangling links in the packaged assets', async (t) => {
  const dir = await fixture(t);
  const accepted = [];
  for (const [file, before, after] of [
    ['manifest.json', '"not_allowed"', '"spanning"'],
    ['manifest.json', '"106"', '"90"'],
    ['manifest.json', '"permissions"', '"host_permissions": ["<all_urls>"], "permissions"'],
    [
      'manifest.json',
      '"permissions"',
      '"optional_host_permissions": ["https://example.org/*"], "permissions"',
    ],
    ['manifest.json', '"default_popup"', '"default_icon": "previous.png", "default_popup"'],
    [
      'manifest.json',
      '"manifest_version"',
      '"externally_connectable": {"matches":["https://example.org/*"]}, "manifest_version"',
    ],
    ['manifest.json', "connect-src 'none'", 'connect-src https:'],
    ['popup.html', 'popup.css', 'previous.css'],
    ['popup.html', 'href="popup.css"', 'src="popup.css"'],
    ['popup.html', 'popup.js', 'https://example.org/popup.js'],
    ['platform.js', './picker.js', './missing-picker.js'],
    ['draft.js', './draftContract.js', '../draftContract.js'],
  ]) {
    const path = join(dir, 'src', file);
    const original = await readFile(path, 'utf8');
    assert.ok(original.includes(before));
    await writeFile(path, original.replace(before, after));
    const result = runBuild(dir);
    if (result.status !== 1) accepted.push(after);
    await writeFile(path, original);
  }
  assert.deepEqual(accepted, []);
});

test('the published text contract is local, independent of the popup and free of runtime imports', async () => {
  const contract = await readFile(new URL('src/draftContract.js', root), 'utf8');
  assert.ok(files.includes('draftContract.js'));
  assert.doesNotMatch(
    contract,
    /\b(?:import|require|window|document|eval|Function|fetch|chrome)\b/,
  );
});

test('MV3 asks only for temporary interaction and session storage, with no background access', async () => {
  const manifestUrl = new URL('src/manifest.json', root);
  const manifest = JSON.parse(await readFile(manifestUrl, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.action.default_popup, 'popup.html');
  assert.deepEqual(manifest.permissions.sort(), ['activeTab', 'scripting', 'storage']);
  assert.equal(manifest.incognito, 'not_allowed');
  for (const field of [
    'host_permissions',
    'optional_host_permissions',
    'optional_permissions',
    'background',
    'content_scripts',
    'web_accessible_resources',
    'externally_connectable',
    'update_url',
  ])
    assert.equal(manifest[field], undefined, field);
  const policy = manifest.content_security_policy.extension_pages.split(';').map((s) => s.trim());
  for (const directive of [
    "default-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "script-src 'self'",
  ]) {
    assert.ok(policy.includes(directive), directive);
  }
});

test('build produces only reviewed files and valid, identical, reproducible ZIPs for both browsers', async () => {
  const build = () => {
    const result = runBuild(root);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /chrome/);
    assert.match(result.stdout, /edge/);
  };
  build();
  let first;
  for (const name of ['chrome', 'edge']) {
    const { zip } = await checkedArchive(name);
    if (first) assert.ok(zip.equals(first), 'Chrome and Edge ZIPs differ');
    first = zip;
  }
  build();
  assert.ok((await readFile(new URL('dist/chrome.zip', root))).equals(first));
});
