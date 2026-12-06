import { expect } from 'chai';
import type { DeniedReason } from '../../src/sso/SsoLoginService';
import {
  DENIED_REASONS,
  buildSavePayload,
  deniedMessage,
  recalledSsoProvider,
  rememberSsoProvider,
  testResultNote,
  emptySsoForm,
  formOfConfig,
  hasBreakGlassAdmin,
  isSafeSsoRedirect,
  parseSsoRoute,
  ssoErrorText,
  validateSsoForm,
  type SsoForm,
} from '../../web/src/ssoModel';

const GUID = '0f0e0d0c-1111-4222-8333-444455556666';

const form = (over: Partial<SsoForm> = {}): SsoForm => ({
  ...emptySsoForm(),
  tenantId: GUID,
  clientId: 'app-client',
  clientSecret: 'a-long-secret',
  localPasswords: true,
  hasBreakGlassAdmin: true,
  ...over,
});

// Every reason the Hub can redirect with; a new DeniedReason fails to compile here until added.
const ALL: Record<DeniedReason, true> = {
  unavailable: true,
  cancelled: true,
  bad_state: true,
  bad_token: true,
  wrong_tenant: true,
  no_role: true,
  no_email: true,
  email_taken: true,
  user_disabled: true,
  ip_not_allowed: true,
};

describe('dashboard SSO (web/src/ssoModel)', () => {
  it('every DeniedReason has a message', () => {
    expect([...DENIED_REASONS].sort()).to.deep.equal(Object.keys(ALL).sort());
    for (const r of Object.keys(ALL) as DeniedReason[]) {
      const m = deniedMessage(r);
      expect(m, r).to.be.a('string').with.length.greaterThan(20);
      expect(m, r).to.not.contain('_'); // never a raw code
    }
    expect(deniedMessage('no_role')).to.contain('Ask your administrator');
    expect(deniedMessage('nope' as DeniedReason)).to.equal(deniedMessage('unavailable'));
  });

  it('names the provider the person used, never Microsoft for another one', () => {
    for (const r of DENIED_REASONS) {
      expect(deniedMessage(r, 'Okta'), r).to.not.contain('Microsoft');
      expect(deniedMessage(r), r).to.not.contain('Microsoft');
    }
    expect(deniedMessage('no_role', 'Okta')).to.contain('Xenon role in Okta');
    expect(deniedMessage('no_role', 'Microsoft')).to.contain('Microsoft Entra');
    expect(deniedMessage('bad_token')).to.match(/^Your identity provider/);
    // The placeholder for a provider saved without a display name is not a name.
    expect(deniedMessage('no_role', 'single sign-on')).to.equal(deniedMessage('no_role'));
  });

  it('says what a test sign-in found, in the provider it tested', () => {
    const note = testResultNote({ role: 'none', email: 'ok' }, 'Okta');
    expect(note).to.contain('Okta').and.not.contain('Entra');
    expect(testResultNote({ role: 'viewer', email: 'missing' })).to.contain('no email address');
    expect(testResultNote({ role: 'viewer', email: 'taken' })).to.contain('admin set-email');
    expect(testResultNote({ role: 'viewer', email: 'ok' }, 'Microsoft')).to.contain(
      'Nobody was signed in',
    );
  });

  it('keeps the provider name for the tab, and copes without storage', () => {
    const items = new Map<string, string>();
    const store = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
    };
    expect(recalledSsoProvider(store)).to.equal(null);
    rememberSsoProvider(store, 'Okta');
    expect(recalledSsoProvider(store)).to.equal('Okta');
    const broken = {
      getItem: (): string => {
        throw new Error('off');
      },
      setItem: (): void => {
        throw new Error('off');
      },
    };
    expect(() => rememberSsoProvider(broken, 'Okta')).to.not.throw();
    expect(recalledSsoProvider(broken)).to.equal(null);
    expect(recalledSsoProvider(null)).to.equal(null);
  });

  it('a tenant that is not a GUID is flagged', () => {
    expect(validateSsoForm(form({ tenantId: 'contoso.onmicrosoft.com' }))).to.satisfy(
      (p: string[]) => p.some((x) => /tenant/i.test(x)),
    );
    expect(validateSsoForm(form({ tenantId: '' }))).to.have.length(1);
    expect(validateSsoForm(form())).to.deep.equal([]);
    expect(validateSsoForm(form({ tenantId: GUID.toUpperCase() }))).to.deep.equal([]);
  });

  it('an unchanged secret is omitted from the save payload', () => {
    const kept = buildSavePayload(form({ clientSecret: '', hasSecret: true }));
    expect(kept).to.not.have.property('clientSecret');
    expect(buildSavePayload(form({ clientSecret: ' new-secret-1 ' }))).to.have.property(
      'clientSecret',
      'new-secret-1',
    );
  });

  it('turning off local passwords with no break-glass admin is flagged', () => {
    const p = validateSsoForm(form({ localPasswords: false, hasBreakGlassAdmin: false }));
    expect(p.join(' ')).to.match(/break-glass/i);
    expect(
      validateSsoForm(form({ localPasswords: false, hasBreakGlassAdmin: true })),
    ).to.deep.equal([]);
    expect(
      validateSsoForm(form({ localPasswords: true, hasBreakGlassAdmin: false })),
    ).to.deep.equal([]);
  });

  it('checks the limits and the secret', () => {
    const bad = (over: Partial<SsoForm>, re: RegExp) =>
      expect(validateSsoForm(form(over)).join(' ')).to.match(re);
    bad({ sessionMaxMinutes: '4' }, /session/i);
    // The Hub caps every session at 7 days, so a longer maximum would mean nothing.
    bad({ sessionMaxMinutes: '10081' }, /session/i);
    bad({ sessionMaxMinutes: '60.5' }, /session/i);
    bad({ apiKeyMaxDays: '0' }, /key/i);
    bad({ apiKeyMaxDays: '3651' }, /key/i);
    bad({ clientId: ' ' }, /client id/i);
    bad({ clientSecret: '', hasSecret: false }, /secret/i);
    bad({ clientSecret: 'short' }, /secret/i);
    bad({ roleViewer: '' }, /role/i);
    bad({ roleViewer: 'Xenon.Admin' }, /different/i);
    expect(validateSsoForm(form({ sessionMaxMinutes: '5', apiKeyMaxDays: '1' }))).to.deep.equal([]);
    expect(
      validateSsoForm(form({ sessionMaxMinutes: '10080', apiKeyMaxDays: '3650' })),
    ).to.deep.equal([]);
  });

  it('sends the role names as the Entra value to Xenon role map and reads them back', () => {
    const f = form({
      roleAdmin: 'A',
      roleEngineer: 'E',
      roleViewer: 'V',
      tenantId: GUID.toUpperCase(),
    });
    const p = buildSavePayload(f);
    expect(p.roleMap).to.deep.equal({ A: 'org_admin', E: 'engineer', V: 'viewer' });
    expect(p.tenantId).to.equal(GUID);
    expect(p.sessionMaxMinutes).to.equal(480);
    const back = formOfConfig(
      {
        tenantId: GUID,
        clientId: 'c',
        clientSecretHint: 'abcd',
        roleMap: { A: 'org_admin', E: 'engineer', V: 'viewer' },
        enabled: false,
        localPasswords: false,
        sessionMaxMinutes: 60,
        apiKeyMaxDays: 30,
        testedAt: null,
        updatedAt: null,
        redirectUri: 'https://hub.example.com/xenon/api/v1/auth/sso/callback',
      },
      true,
    );
    expect(back).to.include({
      roleAdmin: 'A',
      roleEngineer: 'E',
      roleViewer: 'V',
      hasSecret: true,
    });
    expect(back.clientSecret).to.equal('');
    expect(back.sessionMaxMinutes).to.equal('60');
  });

  it('finds a break-glass org admin among the members', () => {
    const m = (role: string, breakGlass: boolean, status = 'active') => ({
      role,
      breakGlass,
      status,
    });
    expect(hasBreakGlassAdmin([m('engineer', true), m('org_admin', false)])).to.equal(false);
    expect(hasBreakGlassAdmin([m('org_admin', true, 'disabled')])).to.equal(false);
    expect(hasBreakGlassAdmin([m('org_admin', true)])).to.equal(true);
  });

  it('says what an error code means', () => {
    for (const code of [
      'not_https',
      'bad_tenant',
      'tenant_taken',
      'not_tested',
      'no_break_glass',
      'discovery_failed',
      'bad_input',
    ]) {
      expect(ssoErrorText(code), code).to.not.equal(code);
    }
    expect(ssoErrorText('something else')).to.equal('something else');
  });

  it('opens only Microsoft sign-in or a localhost address for a test sign-in', () => {
    const ok = [
      'https://login.microsoftonline.com/0f0e/oauth2/v2.0/authorize?client_id=x',
      'http://localhost:9000/authorize',
      'http://127.0.0.1:9000/authorize',
    ];
    for (const u of ok) expect(isSafeSsoRedirect(u), u).to.equal(true);
    const bad = [
      'http://login.microsoftonline.com/x',
      'https://login.microsoftonline.com.evil.test/x',
      'https://evil.test/login.microsoftonline.com',
      'https://user@login.microsoftonline.com/x',
      'javascript:alert(1)',
      'data:text/html,hi',
      '//login.microsoftonline.com/x',
      '',
      undefined,
    ];
    for (const u of bad) expect(isSafeSsoRedirect(u), String(u)).to.equal(false);
  });

  it('reads the address result of a test sign-in, and treats anything else as fine', () => {
    const at = (email: string) =>
      parseSsoRoute(`#/sso-test?role=engineer&email=${email}&claims=oid`);
    expect(at('missing')).to.deep.include({ kind: 'test', role: 'engineer', email: 'missing' });
    expect(at('taken')).to.deep.include({ email: 'taken' });
    expect(at('ok')).to.deep.include({ email: 'ok' });
    expect(at('<script>')).to.deep.include({ email: 'ok' });
    // An older Hub sends no `email`.
    expect(parseSsoRoute('#/sso-test?role=viewer&claims=oid')).to.deep.include({ email: 'ok' });
  });
});

describe('dashboard SSO: a generic OpenID Connect provider (ADR-0054)', () => {
  const oidc = (over: Partial<SsoForm> = {}): SsoForm => ({
    ...emptySsoForm(),
    provider: 'oidc',
    issuer: 'https://acme.okta.com',
    rolesClaim: 'groups',
    displayName: ' Acme SSO ',
    clientId: 'client',
    clientSecret: 'a-long-enough-secret',
    hasBreakGlassAdmin: true,
    ...over,
  });

  it('needs an issuer and a roles claim, not a tenant GUID', () => {
    expect(validateSsoForm(oidc())).to.deep.equal([]);
    expect(validateSsoForm(oidc({ issuer: 'acme.okta.com' })).join(' ')).to.match(/issuer/);
    expect(validateSsoForm(oidc({ rolesClaim: 'has space' })).join(' ')).to.match(/claim/);
  });

  it('sends the issuer exactly as typed (trimmed), the claim and the button name', () => {
    const body = buildSavePayload(oidc({ issuer: ' https://acme.okta.com/ ' }));
    expect(body).to.include({
      provider: 'oidc',
      issuer: 'https://acme.okta.com/',
      rolesClaim: 'groups',
      displayName: 'Acme SSO',
    });
    expect(body).to.not.have.property('tenantId');
  });
});
