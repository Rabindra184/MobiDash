/**
 * Why a page cannot show live screens, in words a person can act on. Browsers offer WebCodecs, which
 * decodes the screens, only in a secure context: HTTPS, or `localhost` on the Hub's own machine. A
 * dashboard opened over plain HTTP at the Hub's network name, as share links built from an `http://`
 * `XENON_PUBLIC_URL` are, has no decoder in any browser, so the fault is the address, not the
 * browser.
 */
export interface PageContext {
  isSecureContext: boolean;
  hasDecoder: boolean;
  host: string;
  port: string;
}

export function liveVideoUnavailable(page: PageContext): string | null {
  if (page.hasDecoder) return null;
  if (!page.isSecureContext) {
    const local = `http://localhost${page.port ? `:${page.port}` : ''}`;
    return (
      `Live screens need HTTPS or localhost, and this page is plain HTTP at ${page.host}. ` +
      `Open it over HTTPS, or at ${local} on the Hub's own machine.`
    );
  }
  return 'This browser cannot decode the stream (WebCodecs is missing). Use a current Chrome, Edge or Safari.';
}
