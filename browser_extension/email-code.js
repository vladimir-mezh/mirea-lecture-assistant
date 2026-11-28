(() => {
  // Re-injection and SPA transitions must not create several waiters for one form.
  globalThis.__mireaEmailCodeCleanup?.();
  const SSO_ORIGIN = 'https://sso.mirea.ru';
  const AUTH_PATH = '/realms/mirea/login-actions/authenticate';
  const ENTRY_PATH = '/realms/mirea/protocol/openid-connect/auth';
  const EMAIL_INPUT = 'input[name="emailCode"], input#emailCode';
  const MAIL_FORM = '#email-code-form, #kc-email-code-form, form[name="email-code-form"]';
  const onSignInPage = () => location.origin === SSO_ORIGIN &&
    [AUTH_PATH, ENTRY_PATH].includes(location.pathname);
  let nonce = '', field = null, requestedAt = 0, askedTag = '', lastPing = 0;
  let preparedChallenge = null;
  let observer = null, timer = null, stopped = false, leaving = false, lastPrepared = 0;
  const connected = !!globalThis.chrome?.runtime?.id;
  const codeTag = text => {
    const match = text.match(/(?:код\S*|\bcode)\s*\(?\s*#\s*([0-9a-z]{1,6})(?![0-9a-z])/i);
    return match ? match[1].toUpperCase() : '';
  };
  const authForm = form => {
    if (!onSignInPage() || form?.method !== 'post' || !form.action) return false;
    try {
      const action = new URL(form.action);
      return action.origin === SSO_ORIGIN && action.pathname === AUTH_PATH;
    } catch (_) { return false; }
  };
  const credentialsForm = form => form?.id === 'kc-form-login' && authForm(form) &&
    !!form.querySelector('input[name="password"]');
  const locate = () => {
    if (leaving || !onSignInPage()) return null;
    const explicit = document.querySelector(EMAIL_INPUT);
    const form = explicit?.form || document.querySelector(`${MAIL_FORM}, #kc-otp-login-form`);
    if (!authForm(form) || form.querySelector('input[name="password"]')) return null;
    const prompt = form.innerText || form.textContent || '';
    const tag = codeTag(prompt) || codeTag(document.body?.innerText || '');
    let input = explicit;
    if (!input && form.matches(MAIL_FORM)) {
      input = form.querySelector('input[autocomplete="one-time-code"], input[type="password"]');
    }
    // The generic Keycloak OTP form is also used for other second factors.
    // Require both a mail prompt and its challenge mark before using an alias.
    if (!input && tag && /почт|e-?mail/i.test(prompt)) {
      input = form.querySelector('input[autocomplete="one-time-code"]');
    }
    if (!input || input.form !== form || input.disabled || input.readOnly || input.hidden ||
        input.type === 'hidden' || input.value || input.name === 'password') return null;
    return {input, tag};
  };
  const send = (message, failed = () => {}) => {
    try { chrome.runtime.sendMessage(message).catch(failed); }
    catch (_) { failed(); }
  };
  const cancel = () => {
    if (nonce) send({type: 'mirea-unwatch', nonce});
    field = null; nonce = ''; requestedAt = 0; lastPing = 0;
  };
  const watch = () => {
    if (stopped) return;
    if (connected && !globalThis.chrome?.runtime?.id) { cleanup(); return; }
    const candidate = locate();
    if (!candidate) { cancel(); return; }
    const {input, tag} = candidate, now = Date.now();
    if (input !== field || tag !== askedTag || now - requestedAt >= 180000) {
      cancel();
      field = input; nonce = crypto.randomUUID(); requestedAt = now; askedTag = tag;
    }
    // Wakes a restarted MV3 worker without allocating another watcher or waiting for mail.
    if (now - lastPing >= 2000) {
      lastPing = now;
      const attempt = nonce;
      send({type: 'mirea-watch', nonce, tag}, () => { if (nonce === attempt) lastPing = 0; });
    }
    // A code screen can also be opened without seeing a credential submit.
    // Renewing the same watch never asks the mailbox to poll faster.
    if (tag !== preparedChallenge) {
      preparedChallenge = tag;
      prepare();
    }
  };
  const listener = (message, _sender, respond) => {
    if (message.type === 'mirea-watch-ended' && message.nonce === nonce) {
      lastPing = 0; watch(); respond({}); return;
    }
    if (!['mirea-probe', 'mirea-fill'].includes(message.type)) return;
    const current = locate();
    const ready = message.nonce === nonce && field && current?.input === field &&
      current.tag === askedTag;
    if (message.type === 'mirea-probe') { respond({ready: !!ready}); return; }
    if (!ready || !/^\d{6}$/.test(message.code || '')) { respond({filled: false}); return; }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(field, message.code);
    field.dispatchEvent(new Event('input', {bubbles: true}));
    field.dispatchEvent(new Event('change', {bubbles: true}));
    respond({filled: field.value === message.code});
    // The worker must acknowledge delivery before it cancels its server-side wait.
    field = null; nonce = ''; lastPing = 0;
  };
  const afterInteraction = () => queueMicrotask(watch);
  const prepare = () => {
    const now = Date.now();
    if (now - lastPrepared < 500) return;
    lastPrepared = now;
    send({type: 'mirea-prepare'}, () => { lastPrepared = 0; });
  };
  const onSubmit = event => {
    if (event.isTrusted && credentialsForm(event.target)) prepare();
    afterInteraction();
  };
  const onClick = event => {
    const button = event.target?.closest?.('button, input[type="submit"]');
    const form = button?.form;
    if (event.isTrusted && button && !button.disabled &&
        ((button.type === 'submit' && credentialsForm(form)) ||
         (button.id === 'resend-button' && authForm(form) && form.querySelector(EMAIL_INPUT)))) {
      prepare();
    }
    afterInteraction();
  };
  const pause = () => { leaving = true; cancel(); };
  const resume = () => { leaving = false; watch(); };
  const documentEvents = {click: onClick, submit: onSubmit, input: afterInteraction,
    visibilitychange: afterInteraction, DOMContentLoaded: afterInteraction};
  const cleanup = () => {
    if (stopped) return;
    stopped = true; cancel(); observer?.disconnect(); clearInterval(timer);
    chrome.runtime.onMessage.removeListener?.(listener);
    for (const [event, listener] of Object.entries(documentEvents))
      document.removeEventListener?.(event, listener, true);
    globalThis.removeEventListener?.('pagehide', pause);
    globalThis.removeEventListener?.('pageshow', resume);
  };
  globalThis.__mireaEmailCodeCleanup = cleanup;
  chrome.runtime.onMessage.addListener(listener);
  observer = new MutationObserver(watch);
  observer.observe(document,
    {subtree: true, childList: true, attributes: true, characterData: true});
  for (const [event, listener] of Object.entries(documentEvents))
    document.addEventListener?.(event, listener, true);
  globalThis.addEventListener?.('pagehide', pause);
  globalThis.addEventListener?.('pageshow', resume);
  timer = setInterval(watch, 1000);
  watch();
})();
