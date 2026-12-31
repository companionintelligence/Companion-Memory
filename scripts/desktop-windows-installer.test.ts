/**
 * What the Windows installers of Memory Desktop say, and what they recognise an installed version by.
 *
 * The MSI replaces the version whose upgrade code it shares, which Tauri makes from the product name. The
 * setup.exe looks for its uninstall entry, named after the product too. The data is in folders named after
 * the identifier. Two things go by the publisher's name: the folder that a person chose in the MSI, and the
 * installed MSI that the setup.exe removes first.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const TAURI = join(process.cwd(), 'frontend/apps/desktop/src-tauri');

interface Config {
  productName?: string;
  mainBinaryName?: string;
  identifier?: string;
  bundle: {
    publisher?: string;
    copyright?: string;
    windows?: {
      wix?: { fragmentPaths?: string[]; componentGroupRefs?: string[] };
      nsis?: { installerHooks?: string };
    };
  };
}

const read = (name: string) => JSON.parse(readFileSync(join(TAURI, name), 'utf8')) as Config;

test('Windows shows who publishes the app', () => {
  // Without a publisher, Tauri takes the second part of the identifier: "ci".
  const { bundle } = read('tauri.windows.conf.json');

  assert.equal(bundle.publisher, 'Companion Intelligence');
  assert.equal(bundle.copyright, 'Copyright LifeScope INC, DBA Companion Intelligence');
});

test('an update still replaces the installed version and keeps its data', () => {
  const base = read('tauri.conf.json');
  const windows = read('tauri.windows.conf.json');

  assert.equal(windows.productName ?? base.productName, 'Companion Memory');
  assert.equal(windows.mainBinaryName ?? base.mainBinaryName, 'ci-server-desktop');
  assert.equal(windows.identifier ?? base.identifier, 'computer.ci.app.server');
});

test('an update from a version published as "ci" goes to the folder that version is in', () => {
  const wix = read('tauri.windows.conf.json').bundle.windows?.wix;
  assert.deepEqual(wix?.fragmentPaths, ['windows/previous-publisher.wxs']);

  const fragment = readFileSync(join(TAURI, 'windows/previous-publisher.wxs'), 'utf8');
  const searches = [...fragment.matchAll(/<RegistrySearch [^>]*Root="(\w+)" Key="([^"]+)"/g)];
  assert.deepEqual(
    searches.map(([, root, key]) => `${root}\\${key}`),
    [
      'HKCU\\Software\\ci\\Companion Memory',
      'HKCU\\Software\\ci\\Companion Memory',
      'HKLM\\Software\\ci\\Companion Memory',
    ],
  );
  // A folder found under today's name, or chosen in the installer, comes first.
  assert.match(
    fragment,
    /<SetProperty Id="INSTALLDIR" [^>]*After="AppSearch" Sequence="both">PREVIOUSPUBLISHERDIR AND NOT INSTALLDIR</,
  );
  // Without a reference the linker leaves the file out.
  for (const id of wix?.componentGroupRefs ?? []) {
    assert.match(fragment, new RegExp(`<ComponentGroup Id="${id}"`));
  }

  assert.equal(wix?.componentGroupRefs?.length, 1);
});

test('the setup.exe removes an MSI published as "ci" first', () => {
  const { bundle } = read('tauri.windows.conf.json');
  assert.equal(bundle.windows?.nsis?.installerHooks, 'windows/previous-publisher.nsh');

  const hook = readFileSync(join(TAURI, 'windows/previous-publisher.nsh'), 'utf8');
  assert.match(hook, /^!macro NSIS_HOOK_PREINSTALL$/m);
  assert.match(hook, /\$PreviousPublisherValue == "\$\{PRODUCTNAME\}"/);
  assert.match(hook, /\$PreviousPublisherValue == "ci"/);
  assert.match(hook, /ExecWait '"\$SYSDIR\\msiexec\.exe" \/x \$PreviousPublisherKey'/);
});
