import React from 'react';
import ReactDOM from 'react-dom/client';
import './tokens.css';
import { App } from './App';
import { LoginGate } from './LoginGate';
import { parseConsentRoute, parseWatchRoute, pendingConsent, rememberConsent } from './auth';
import { WatchScreen } from './screens/Watch';
import { OAuthConsentScreen } from './screens/OAuthConsent';
import { tabStore } from './consentReturn';
import { applyTheme, getTheme } from './theme';

// Before the first paint, so a chosen theme never flashes the other one.
applyTheme(getTheme());

const style = document.createElement('style');
style.textContent = `.btn-hover:hover:not(:disabled) { background: var(--hover-bg, var(--surface-inset)) !important; }`;
document.head.appendChild(style);

// A share link (`#/watch/<token>`) needs no sign-in: the token is its only credential.
const watchToken = parseWatchRoute(window.location.hash);
// A hash-only navigation does not reload: entering, leaving or changing a share link picks the
// page again.
window.addEventListener('hashchange', () => {
  if (parseWatchRoute(window.location.hash) !== watchToken) window.location.reload();
  if (parseConsentRoute(window.location.hash) !== consentId) window.location.reload();
});

// An agent's sign-in (`#/oauth/consent/<id>`, ADR-0045) is answered on a page of its own, signed
// in. A Microsoft sign-in comes back to `/xenon/` without the hash, so the id is kept for this tab
// until the page has opened it.
const consentId =
  parseConsentRoute(window.location.hash) ?? pendingConsent(tabStore(), window.location.hash);
if (consentId) {
  rememberConsent(tabStore(), consentId);
  if (!parseConsentRoute(window.location.hash)) {
    window.history.replaceState(
      null,
      '',
      `${window.location.pathname}#/oauth/consent/${consentId}`,
    );
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {watchToken ? (
      <WatchScreen token={watchToken} />
    ) : consentId ? (
      <LoginGate>
        <OAuthConsentScreen id={consentId} />
      </LoginGate>
    ) : (
      <LoginGate>
        <App />
      </LoginGate>
    )}
  </React.StrictMode>,
);
