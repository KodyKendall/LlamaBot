// LP-73: a spreadsheet added by "Send image to AI" or by drag and drop must be
// uploaded, like "Upload file" does. As a base64 attachment no model can read it.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { FileAttachmentManager } = await import(
  resolve(APP_ROOT, 'frontend', 'chat', 'ui', 'FileAttachmentManager.js')
);

const fakeFile = (name, type, size = 1024) => ({ name, type, size });
const element = () => ({ setAttribute() {}, remove() {}, style: {} });

/** Every upload waits for `release()`, so a test can act while it is running. */
function setup({ fail = false } = {}) {
  const alerts = [];
  const posted = [];
  let release;
  const gate = new Promise(done => { release = done; });
  globalThis.document = { createElement: element, body: { appendChild() {} } };
  globalThis.alert = text => alerts.push(text);
  globalThis.FormData = class { append(_, file) { this.file = file; } };
  globalThis.fetch = async (url, { body }) => {
    posted.push([url, body.file.name]);
    await gate;
    return fail
      ? { ok: false, statusText: 'x', json: async () => ({ detail: 'disk full' }) }
      : { ok: true, json: async () => ({ filename: body.file.name, path: `app/imports/${body.file.name}`, size: 1 }) };
  };
  const manager = new FileAttachmentManager();
  manager.fileInput = { value: 'C:\\fakepath\\x' };
  manager.encodeFile = async () => 'BASE64';
  return { manager, alerts, posted, release };
}

for (const [name, type] of [
  ['leads.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['LEADS.CSV', ''],
  ['leads.csv', 'application/vnd.ms-excel'],
  ['macro.xlsm', ''],
  ['old.xls', 'application/vnd.ms-excel'],
]) {
  test(`${name} (type "${type}") is uploaded, not sent as base64`, async () => {
    const { manager, alerts, posted, release } = setup();
    release();
    await manager.handleFileSelect([fakeFile(name, type)]);

    assert.deepEqual(posted, [['/api/upload-to-assets', name]]);
    assert.deepEqual(manager.getAttachments().map(a => [a.type, a.path]), [['uploaded_file', `app/imports/${name}`]]);
    assert.deepEqual(alerts, []);
    assert.equal(manager.fileInput.value, '', 'the same file can be picked again');
  });
}

test('an image and a spreadsheet dropped together each take their own path', async () => {
  const { manager, posted, release } = setup();
  release();
  await manager.handleFileSelect([fakeFile('a.xlsx', ''), fakeFile('b.png', 'image/png')]);

  assert.deepEqual(posted.map(([, name]) => name), ['a.xlsx']);
  const byName = Object.fromEntries(manager.getAttachments().map(a => [a.filename, a]));
  assert.equal(byName['b.png'].data, 'BASE64');
  assert.equal(byName['a.xlsx'].data, undefined);
});

test('vision off refuses the image and still uploads the spreadsheet', async () => {
  const { manager, release } = setup();
  release();
  manager.blockImages = true;
  await manager.handleFileSelect([fakeFile('a.xlsx', ''), fakeFile('b.png', 'image/png')]);

  assert.deepEqual(manager.getAttachments().map(a => a.filename), ['a.xlsx']);
});

test('a send can wait for a running upload, then sees the file', async () => {
  const { manager, release } = setup();
  const selecting = manager.handleFileSelect([fakeFile('a.xlsx', '')]);
  await Promise.resolve();

  assert.equal(manager.hasPendingUploads(), true);
  assert.equal(manager.hasAttachments(), false);
  const waiting = manager.waitForUploads();
  release();
  assert.equal(await waiting, true);
  assert.equal(manager.hasAttachments(), true);
  assert.equal(manager.hasPendingUploads(), false);
  await selecting;
});

test('a failed upload says so, attaches nothing, and tells the waiting send', async () => {
  const { manager, alerts, release } = setup({ fail: true });
  const selecting = manager.handleFileSelect([fakeFile('a.xlsx', '')]);
  await Promise.resolve();
  const waiting = manager.waitForUploads();
  release();

  assert.equal(await waiting, false);
  await selecting;
  assert.equal(manager.hasAttachments(), false);
  assert.match(alerts.join(), /a\.xlsx.*disk full/);
});

test('a spreadsheet over the size limit is refused before any upload', async () => {
  const { manager, alerts, posted } = setup();
  await manager.handleFileSelect([fakeFile('big.xlsx', '', 251 * 1024 * 1024)]);

  assert.deepEqual(posted, []);
  assert.match(alerts.join(), /too large/);
});

test('the "not supported" alert names what is accepted, spreadsheets included', async () => {
  const { manager, alerts } = setup();
  await manager.handleFileSelect([fakeFile('a.exe', 'application/x-msdownload')]);

  assert.match(alerts.join(), /Excel/);
  assert.equal(manager.hasAttachments(), false);
});
