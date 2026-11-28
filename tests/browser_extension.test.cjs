const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const {webcrypto} = require('node:crypto');
const source = name => fs.readFileSync(path.join(__dirname, '..', 'browser_extension', name), 'utf8');

// The chrome.* parts of the worker that only its self-update and hello use.
function lifecycle() {
  return {alarms: {create() {}, onAlarm: {addListener() {}}},
    storage: {local: {get: async () => ({}), set: async () => {}}}};
}

const SSO = 'https://sso.mirea.ru';
const AUTH = '/realms/mirea/login-actions/authenticate';

function page(origin = SSO, fieldName = 'emailCode', options = {}) {
  let listener, watch;
  const listeners = new Set();
  const documentListeners = new Map();
  const sent = [];
  class Input {
    constructor() { this.name = fieldName; this._value = ''; this.events = []; }
    get value() { return this._value; }
    set value(value) { this._value = value; }
    dispatchEvent(event) { this.events.push(event.type); }
  }
  const input = new Input();
  const form = {
    id: options.formId ?? 'kc-otp-login-form',
    method: 'post', action: options.action ?? SSO + AUTH, innerText: options.prompt ?? '',
    matches: () => false,
    querySelector: selector => {
      if (selector === 'input[name="password"]') return fieldName === 'password' ? input : null;
      if (selector.includes('one-time-code')) return fieldName === 'otp' ? input : null;
      return fieldName === 'emailCode' ? input : null;
    },
  };
  input.form = form;
  const context = {
    location: {origin, pathname: options.pathname ?? AUTH},
    crypto: webcrypto, HTMLInputElement: Input, Event, URL,
    Date, setInterval: () => {}, clearInterval() {}, queueMicrotask,
    MutationObserver: class {constructor(callback) {watch = callback;} observe() {} disconnect() {}},
    document: {
      addEventListener: (type, handler) => documentListeners.set(type, handler),
      removeEventListener: type => documentListeners.delete(type),
      querySelector: selector => selector.includes('#kc-otp-login-form') && form.id === 'kc-otp-login-form'
        ? form : form.querySelector(selector),
    },
    chrome: {runtime: {
      sendMessage: message => {sent.push(message); return Promise.resolve();},
      onMessage: {addListener: callback => {listener = callback; listeners.add(callback);},
        removeListener: callback => listeners.delete(callback)},
    }},
  };
  vm.runInNewContext(source('email-code.js'), context);
  const message = value => {let response; listener(value, {}, r => {response = r;}); return response;};
  return {input, sent, message, watch, context, listeners,
    interaction: (type, event) => documentListeners.get(type)(event),
    rerun: () => vm.runInNewContext(source('email-code.js'), context)};
}

test('inactive browser tab receives code only in the explicit email field', () => {
  const p = page();
  const nonce = p.sent[0].nonce;
  assert.equal(p.message({type: 'mirea-probe', nonce}).ready, true);
  assert.equal(p.message({type: 'mirea-fill', nonce, code: '123456'}).filled, true);
  assert.equal(p.input.value, '123456');
  assert.deepEqual(p.input.events, ['input', 'change']);
  assert.equal(p.message({type: 'mirea-fill', nonce, code: '654321'}).filled, false);
});
test('chat origin and password field never receive a code', () => {
  assert.equal(page('https://discord.com').sent.length, 0);
  assert.equal(page(SSO, 'password').sent.length, 0);
  assert.equal(page(SSO, 'emailCode', {action: 'https://example.invalid/'}).sent.length, 0);
});

test('a renamed field is accepted only when the prompt identifies an email challenge', () => {
  const p = page(SSO, 'otp', {prompt: 'Введите код (#B3), отправленный на почту.'});
  const request = p.sent[0];
  assert.equal(request.tag, 'B3');
  assert.equal(p.message({type: 'mirea-fill', nonce: request.nonce, code: '123456'}).filled, true);
  assert.equal(page(SSO, 'otp', {prompt: 'Введите код (#B3) из приложения.'}).sent.length, 0);
  assert.equal(page(SSO, 'otp', {prompt: 'Введите код, отправленный на почту.'}).sent.length, 0);
});

test('credential submission prewarms the worker without requesting a code', () => {
  const p = page(SSO, 'password', {
    formId: 'kc-form-login', pathname: '/realms/mirea/protocol/openid-connect/auth',
  });
  const form = p.input.form;
  p.interaction('submit', {target: form, isTrusted: false});
  assert.equal(p.sent.length, 0);
  p.interaction('submit', {target: form, isTrusted: true});
  p.interaction('click', {isTrusted: true, target: {closest: () => ({form, type: 'submit'})}});
  assert.deepEqual(Array.from(p.sent, message => message.type), ['mirea-prepare']);
  assert.deepEqual(Object.keys(p.sent[0]), ['type']);
});
test('stale challenge and nonempty input are never overwritten', () => {
  const p = page(), nonce = p.sent[0].nonce;
  assert.equal(p.message({type: 'mirea-fill', nonce: 'old', code: '123456'}).filled, false);
  p.input.value = 'user-entered';
  assert.equal(p.message({type: 'mirea-fill', nonce, code: '123456'}).filled, false);
  assert.equal(p.input.value, 'user-entered');
});

test('reinjection replaces the old listener and explicitly cancels its waiter', () => {
  const p = page();
  const old = p.sent[0].nonce;
  p.rerun();
  assert.equal(p.listeners.size, 1);
  assert(p.sent.some(message => message.type === 'mirea-unwatch' && message.nonce === old));
  assert.equal(p.message({type: 'mirea-probe', nonce: old}).ready, false);
});

test('a challenge changed before the mutation callback cannot receive the old code', () => {
  const p = page();
  const nonce = p.sent[0].nonce;
  p.context.document.body = {innerText: 'Введите код (#A2)'};
  assert.equal(p.message({type: 'mirea-fill', nonce, code: '123456'}).filled, false);
  p.watch();
  assert(p.sent.some(message => message.type === 'mirea-unwatch' && message.nonce === nonce));
  assert.equal(p.sent.filter(message => message.type === 'mirea-watch').at(-1).tag, 'A2');
});
test('worker delivers to the original tab, not the currently active one', async () => {
  let listener;
  const destinations = [], requests = [];
  let filled = false;
  const context = {
    crypto: webcrypto, TextEncoder, Uint8Array, URL, Date, AbortSignal, AbortController, setTimeout,
    fetch: async (url, options) => {
      if (url === 'extension:config') return {json: async () => ({port: 1, token: 'fixture'})};
      requests.push([url, options]);
      return {ok: true, json: async () => url.endsWith('/poll') ?
        {code: '123456', receipt: 'fixture-receipt'} : {}};
    },
    chrome: {
      ...lifecycle(),
      runtime: {getURL: () => 'extension:config', onMessage: {addListener: f => {listener = f;}},
        onStartup: {addListener() {}}, onInstalled: {addListener() {}}},
      tabs: {sendMessage: async (tab, message) => {
        destinations.push(tab);
        if (message.type === 'mirea-probe') return {ready: true};
        if (message.type === 'mirea-fill') {filled = true; return {filled: true};}
        return {};
      }},
    },
  };
  vm.runInNewContext(source('code-worker.js'), context);
  listener({type: 'mirea-watch', nonce: 'fixture'}, {frameId: 0, tab: {id: 37},
    url: 'https://sso.mirea.ru/realms/mirea/login-actions/authenticate'});
  for (let i = 0; i < 50 && requests.length < 3; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(filled, true);
  assert(destinations.every(tab => tab === 37));
  assert(requests.some(([url]) => url.endsWith('/ack')));
  const count = requests.length;
  listener({type: 'mirea-watch', nonce: 'chat'}, {frameId: 0, tab: {id: 99}, url: 'https://discord.com'});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(requests.length, count);
});

function worker({disk, loaded, signInTabs = [], reloadedAt = 0, appUp = true}) {
  const calls = {reloads: 0, hellos: 0, injected: [], stored: []};
  const handlers = {};
  const context = {
    crypto: webcrypto, TextEncoder, Uint8Array, URL, Date, AbortSignal, AbortController, setTimeout,
    fetch: async (url) => {
      if (url === 'extension:manifest.json') return {json: async () => disk};
      if (url === 'extension:bridge-config.json') return {json: async () => ({port: 1, token: 't'})};
      if (!appUp) throw new Error('connection refused');
      if (url.endsWith('/hello')) calls.hellos++;
      return {ok: true, json: async () => ({})};
    },
    chrome: {
      alarms: {create() {}, onAlarm: {addListener: f => {handlers.alarm = f;}}},
      storage: {local: {get: async () => ({reloadedAt}), set: async v => {calls.stored.push(v);}}},
      tabs: {query: async () => signInTabs, sendMessage: async () => ({})},
      scripting: {executeScript: async ({target}) => {calls.injected.push(target.tabId);}},
      runtime: {
        getURL: name => `extension:${name}`, getManifest: () => loaded,
        reload: () => {calls.reloads++;},
        onMessage: {addListener() {}},
        onStartup: {addListener: f => {handlers.startup = f;}},
        onInstalled: {addListener: f => {handlers.installed = f;}},
      },
    },
  };
  vm.runInNewContext(source('code-worker.js'), context);
  const settle = () => new Promise(r => setTimeout(r, 20));
  return {calls, handlers, settle};
}

test('new files from an app update reload the extension by itself', async () => {
  const w = worker({disk: {version_name: '1.2.0 new'}, loaded: {version_name: '1.2.0 old'}});
  w.handlers.alarm({name: 'mirea-hello'});
  await w.settle();
  assert.equal(w.calls.reloads, 1);
  assert.equal(w.calls.hellos, 0);
});
test('unchanged files: no reload, the app hears hello', async () => {
  const w = worker({disk: {version_name: '1.2.0 same'}, loaded: {version_name: '1.2.0 same'}});
  w.handlers.alarm({name: 'mirea-hello'});
  await w.settle();
  assert.equal(w.calls.reloads, 0);
  assert.equal(w.calls.hellos, 1);
});
test('never reloads in the middle of a sign-in, nor twice in ten minutes', async () => {
  const busy = worker({disk: {version_name: 'b'}, loaded: {version_name: 'a'},
    signInTabs: [{id: 5}]});
  busy.handlers.alarm({name: 'mirea-hello'});
  await busy.settle();
  assert.equal(busy.calls.reloads, 0);
  const recent = worker({disk: {version_name: 'b'}, loaded: {version_name: 'a'},
    reloadedAt: Date.now() - 60000});
  recent.handlers.alarm({name: 'mirea-hello'});
  await recent.settle();
  assert.equal(recent.calls.reloads, 0);
});
test('a fresh install serves sign-in tabs already open; a browser update does not', async () => {
  const w = worker({disk: {}, loaded: {}, signInTabs: [{id: 7}]});
  w.handlers.installed({reason: 'install'});
  await w.settle();
  assert.deepEqual(w.calls.injected, [7]);
  const again = worker({disk: {}, loaded: {}, signInTabs: [{id: 7}]});
  again.handlers.installed({reason: 'chrome_update'});
  await again.settle();
  assert.deepEqual(again.calls.injected, []);
});
test('app not running: hello fails quietly', async () => {
  const w = worker({disk: {}, loaded: {}, appUp: false});
  w.handlers.startup();
  await w.settle();
  assert.equal(w.calls.reloads, 0);
});

test('the page mark goes with the request, and a left code form means signed in', async () => {
  let listener;
  const bodies = [];
  const context = {
    crypto: webcrypto, TextEncoder, Uint8Array, URL, Date, AbortSignal, AbortController,
    setTimeout: (f) => setTimeout(f, 1),
    fetch: async (url, options) => {
      if (url === 'extension:config') return {json: async () => ({port: 1, token: 'fixture'})};
      bodies.push([url.replace(/^.*\//, '/'), JSON.parse(options.body)]);
      return {ok: true, json: async () => url.endsWith('/poll') ?
        {code: '147789', receipt: 'r'} : {}};
    },
    chrome: {
      ...lifecycle(),
      runtime: {getURL: () => 'extension:config', onMessage: {addListener: f => {listener = f;}},
        onStartup: {addListener() {}}, onInstalled: {addListener() {}}},
      tabs: {
        sendMessage: async (_tab, message) => message.type === 'mirea-probe' ? {ready: true} :
          message.type === 'mirea-fill' ? {filled: true} : {},
        get: async () => ({url: undefined}),  // moved on to Пульс
      },
    },
  };
  vm.runInNewContext(source('code-worker.js'), context);
  listener({type: 'mirea-watch', nonce: 'n', tag: 'A2'}, {frameId: 0, tab: {id: 3},
    url: 'https://sso.mirea.ru/realms/mirea/login-actions/authenticate'});
  for (let i = 0; i < 100 && !bodies.some(([p]) => p === '/signed-in'); i++) {
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(bodies.find(([p]) => p === '/poll')[1].tag, 'A2');
  assert(bodies.some(([p]) => p === '/signed-in'));
});
