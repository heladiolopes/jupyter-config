import { hasCredentials, webURL } from './config.js';

export function route(value, origins) {
  let url;
  try {
    url = webURL(value);
  } catch {
    return 'block';
  }
  if (origins.has(url.origin)) return 'internal';
  return hasCredentials(url) ? 'block' : 'external';
}

// Authenticate just the first top-level request. Jupyter issues a session
// cookie in response, so subsequent loads and WebSockets need no token.
export function firstRequest(target) {
  const expected = new URL(target.url);
  expected.hash = '';
  let token = target.token;
  return (details, done) => {
    if (token && details.resourceType === 'mainFrame' && details.url === expected.href) {
      const headers = { ...details.requestHeaders, Authorization: 'token ' + token };
      token = undefined;
      done({ requestHeaders: headers });
    } else {
      done({});
    }
  };
}

export function secureSession(session, target) {
  if (target.token) session.webRequest.onBeforeSendHeaders(firstRequest(target));
  const allowed = new Set(['clipboard-sanitized-write', 'clipboard-read', 'fullscreen']);
  const permit = (permission, url, main) =>
    main && URL.parse(url)?.origin === target.url.origin && allowed.has(permission);
  session.setPermissionCheckHandler((_, permission, origin, details) =>
    permit(permission, origin, details.isMainFrame));
  session.setPermissionRequestHandler((_, permission, respond, details) =>
    respond(permit(permission, details.requestingUrl, details.isMainFrame)));
  // Leave the save path unset so Chromium shows the native Save As dialog.
  session.on('will-download', (event, item) => {
    const url = URL.parse(item.getURL());
    if (url?.origin !== target.url.origin && url?.protocol !== 'data:') event.preventDefault();
  });
}

export function navigation(contents, origins, openExternal, report) {
  // Observe native input without intercepting or replaying the event in Lab.
  let activatedUntil = 0;
  contents.on('before-mouse-event', (_, input) => {
    if (input.type === 'mouseUp') activatedUntil = Date.now() + 1000;
  });
  contents.on('before-input-event', (_, input) => {
    if (input.type === 'keyDown' && !input.isAutoRepeat) activatedUntil = Date.now() + 1000;
  });
  contents.on('blur', () => { activatedUntil = 0; });

  function external(url) {
    if (Date.now() > activatedUntil) return;
    activatedUntil = 0;
    openExternal(new URL(url).href).catch(() => report('Unable to open the system browser.'));
  }

  contents.on('will-navigate', event => {
    const action = route(event.url, origins);
    if (action === 'internal') return;
    event.preventDefault();
    if (action === 'external' && event.initiator === contents.mainFrame) external(event.url);
  });
  contents.on('will-redirect', event => {
    if (event.isMainFrame && route(event.url, origins) !== 'internal') {
      event.preventDefault();
      report('Blocked a redirect. Add trusted sign-in origins to browser.auth_origins in your desktop configuration.');
    }
  });
  contents.setWindowOpenHandler(({ url, postBody }) => {
    const action = route(url, origins);
    if (!postBody && action === 'internal') {
      contents.loadURL(url).catch(() => report('Unable to open the Jupyter link.'));
    } else if (!postBody && action === 'external') {
      external(url);
    }
    return { action: 'deny' };
  });
}
