import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const popup = await readFile(new URL('../muse-cookice-extension/popup.js', import.meta.url), 'utf8');
function popupContext() {
  const elements = new Map();
  const button = (name) => {
    if (!elements.has(name)) elements.set(name, { textContent: '', disabled: false, classList: { toggle() {}, add() {}, remove() {} } });
    return elements.get(name);
  };
  const context = vm.createContext({
    chrome: {},
    document: { addEventListener() {}, getElementById: button },
  });
  vm.runInContext(popup, context);
  return { context, button };
}

test('export is unavailable while a fresh snapshot is being collected', async () => {
  const { context, button } = popupContext();
  let finish;
  const cookieRead = new Promise(resolve => { finish = resolve; });
  context.fixtureCookieRead = () => cookieRead;
  vm.runInContext(`fetchMuseCookies = fixtureCookieRead;
    fetchMuseTokenResilient = async () => ({ vm_id: 'sample-vm', hatch_token: 'example-token' });`, context);
  const refreshing = vm.runInContext('refreshAll()', context);
  assert.equal(button('btn-fetch').disabled, true);
  assert.equal(button('btn-dl-all').disabled, true);
  finish([{ name: 'sample', value: 'fixture', httpOnly: false }]);
  await refreshing;
  assert.equal(button('btn-fetch').disabled, false);
  assert.equal(button('btn-dl-all').disabled, false);
  assert.equal(button('vmid-stats').textContent, 'sample-vm');
});


test('a partial first refresh exposes only its successfully read sections', async () => {
  const { context, button } = popupContext();
  vm.runInContext(`fetchMuseCookies = async () => [{ name: 'sample', value: 'fixture', httpOnly: false }];
    fetchMuseTokenResilient = async () => { throw new Error('unavailable'); };`, context);
  await vm.runInContext('refreshAll()', context);
  assert.equal(button('btn-dl-cookies').disabled, false);
  assert.equal(button('btn-dl-token').disabled, true);
  assert.equal(button('btn-dl-vmid').disabled, true);
  assert.equal(button('status-badge').textContent, 'Cookie 就绪');
});

test('publishes the post-exchange Cookie even if fetching a token later fails', async () => {
  const { context, button } = popupContext();
  vm.runInContext(`let jar = 'before';
    fetchMuseCookies = async () => [{name:'sample', value:jar, path:'/', domain:'muse.ai'}];
    fetchMuseTokenResilient = async () => {
      jar = 'rotated';
      return { vm_id: 'sample-vm', hatch_token: 'example-token' };
    };`, context);
  await vm.runInContext('refreshAll()', context);
  assert.equal(button('status-badge').textContent, '就绪');
  assert.equal(vm.runInContext('buildAllCredentialsPayload().cookie_items[0].value', context), 'rotated');
  await vm.runInContext(`fetchMuseTokenResilient = async () => {
    jar = 'again'; throw new Error('session unavailable');
  }; refreshAll()`, context);
  assert.equal(vm.runInContext('buildCookiesPayload().cookie', context), 'sample=again');
  await vm.runInContext(`fetchMuseCookies = async () => { throw new Error('unavailable'); }; refreshAll()`, context);
  assert.equal(button('btn-dl-cookies').disabled, true);
  assert.equal(vm.runInContext('buildAllCredentialsPayload().cookie_items.length', context), 0);
});
