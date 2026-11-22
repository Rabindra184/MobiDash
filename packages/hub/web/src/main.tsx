import React from 'react';
import ReactDOM from 'react-dom/client';
import './tokens.css';
import { App } from './App';
import { LoginGate } from './LoginGate';

const style = document.createElement('style');
style.textContent = `.btn-hover:hover:not(:disabled) { background: var(--hover-bg, var(--surface-inset)) !important; }`;
document.head.appendChild(style);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LoginGate>
      <App />
    </LoginGate>
  </React.StrictMode>,
);
