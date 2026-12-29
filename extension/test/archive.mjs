import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { URL } from 'node:url';
import { crc32 } from 'node:zlib';

const root = new URL('../', import.meta.url);
export const files = [
  'draft.js',
  'draftContract.js',
  'manifest.json',
  'picker.js',
  'platform.js',
  'popup.css',
  'popup.html',
  'popup.js',
];

// Only the named, uncompressed entries emitted by build.mjs are eligible to load.
export async function checkedArchive(name) {
  assert.ok(['chrome', 'edge'].includes(name));
  const dir = new URL('dist/' + name + '/', root);
  assert.deepEqual((await readdir(dir)).sort(), files);
  const zip = await readFile(new URL('dist/' + name + '.zip', root));
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  assert.equal(zip.readUInt16LE(end + 10), files.length);
  let at = zip.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < files.length; i++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const length = zip.readUInt16LE(at + 28);
    const file = zip.toString('utf8', at + 46, at + 46 + length);
    assert.ok(files.includes(file));
    assert.equal(entries.has(file), false);
    assert.equal(zip.readUInt16LE(at + 10), 0);
    const source = await readFile(new URL('src/' + file, root));
    assert.deepEqual(await readFile(new URL(file, dir)), source);
    const local = zip.readUInt32LE(at + 42);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    assert.equal(zip.readUInt16LE(local + 26), length);
    assert.ok(zip.toString('utf8', local + 30, local + 30 + length) === file);
    assert.equal(zip.readUInt32LE(local + 14), crc32(source));
    assert.equal(zip.readUInt32LE(at + 16), crc32(source));
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + zip.readUInt32LE(at + 20));
    assert.ok(data.equals(source), file);
    entries.set(file, data);
    at += 46 + length + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  assert.deepEqual([...entries.keys()].sort(), files);
  assert.equal(at, end);
  return { zip, entries };
}
