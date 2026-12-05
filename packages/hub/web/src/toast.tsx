// Short confirmations of an action that has no other visible result: "Copied", "Tags saved".
// One line, state dot and word, bottom of the screen, gone after a few seconds. Errors that need
// a decision stay inline (FieldError, ErrorBanner); a toast never carries one.

import { useEffect, useState } from 'react';
import { Status } from './primitives';
import type { StateTone } from './primitives';

interface ToastItem {
  id: number;
  message: string;
  tone: StateTone;
}

let next = 1;
let items: ToastItem[] = [];
const listeners = new Set<(items: ToastItem[]) => void>();
const emit = () => listeners.forEach((l) => l(items));

/** Shows `message` for four seconds. `tone` colours its dot: ok (default) or error. */
export function toast(message: string, tone: StateTone = 'ok'): void {
  const item = { id: next++, message, tone };
  // At most three at once: a burst of actions should not cover the page.
  items = [...items, item].slice(-3);
  emit();
  setTimeout(() => {
    items = items.filter((t) => t.id !== item.id);
    emit();
  }, 4000);
}

/** Rendered once, by the app shell. */
export function Toaster() {
  const [shown, setShown] = useState<ToastItem[]>(items);
  useEffect(() => {
    listeners.add(setShown);
    return () => {
      listeners.delete(setShown);
    };
  }, []);
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[300] flex flex-col items-center gap-2 pointer-events-none max-w-[calc(100vw-32px)]"
    >
      {shown.map((t) => (
        <div
          key={t.id}
          className="px-3 py-2 bg-raised border border-line-menu rounded-control text-ink"
          style={{ boxShadow: 'var(--shadow-menu)' }}
        >
          <Status tone={t.tone} style={{ color: 'var(--text-primary)', whiteSpace: 'normal' }}>
            {t.message}
          </Status>
        </div>
      ))}
    </div>
  );
}

/** Copies `text` and confirms with a toast naming `what`; a refused clipboard says so instead. */
export async function copyWithToast(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied ${what}`);
  } catch {
    // The clipboard API exists only on HTTPS pages and localhost; over plain HTTP the address,
    // not the browser, is why.
    const why =
      typeof window !== 'undefined' && !window.isSecureContext
        ? 'copying needs the dashboard over HTTPS or on localhost; select the text instead'
        : 'the browser refused the clipboard';
    toast(`Could not copy ${what}: ${why}`, 'error');
  }
}
