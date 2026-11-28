import React from 'react';
import ReactDOM from 'react-dom/client';
import './tokens.css';
import { App } from './App';
import { LoginGate } from './LoginGate';
import { parseWatchRoute } from './auth';
import { WatchScreen } from './screens/Watch';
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
});

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {watchToken ? (
      <WatchScreen token={watchToken} />
    ) : (
      <LoginGate>
        <App />
      </LoginGate>
    )}
  </React.StrictMode>,
);
