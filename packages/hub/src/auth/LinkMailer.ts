import nodemailer from 'nodemailer';
import { createLogger } from '@xenon-device-management/core';
import type { LinkResult } from './UserTokenService';

const log = createLogger('LinkMailer');

/** What sends one email; nodemailer over SMTP in the Hub, a fake in tests. */
export interface MailTransport {
  send(mail: { to: string; subject: string; text: string }): Promise<void>;
}

export interface LinkMailerConfig {
  /** XENON_SMTP_URL: `smtp://user:pass@host:587` or `smtps://...:465`; a secret, never logged. */
  smtpUrl?: string;
  /** XENON_SMTP_FROM: the From address. */
  from?: string;
  /** XENON_PUBLIC_URL: links are built from it; without it nothing is emailed. */
  publicUrl?: string;
}

/**
 * Emails one-time invitation and password-reset links. On only when SMTP and the Hub's public
 * address are both configured: an emailed link must point where people reach the Hub, never at
 * the address a request happened to arrive on. A link is a credential: it is put in the email
 * and nowhere else, never logged, and there is no fallback that writes it anywhere.
 */
export class LinkMailer {
  private readonly transport: MailTransport | null;

  constructor(config: LinkMailerConfig, transport?: MailTransport) {
    const configured = !!config.smtpUrl?.trim() && !!config.publicUrl?.trim();
    if (!configured) {
      this.transport = null;
      return;
    }
    if (transport) {
      this.transport = transport;
      return;
    }
    const smtp = nodemailer.createTransport(config.smtpUrl!.trim());
    const from = config.from?.trim() || 'Xenon <noreply@xenon.invalid>';
    this.transport = {
      send: async (mail) => {
        await smtp.sendMail({ from, ...mail });
      },
    };
  }

  /** Whether links can be emailed at all. */
  get enabled(): boolean {
    return this.transport !== null;
  }

  async sendReset(to: string, link: LinkResult): Promise<void> {
    await this.deliver(to, 'Reset your Xenon password', [
      'Someone asked to reset the password of your Xenon account.',
      '',
      'Set a new password here:',
      link.url,
      '',
      `The link works once and until ${link.expiresAt.toUTCString()}.`,
      'If you did not ask for this, you can ignore this email: your password stays as it is.',
    ]);
  }

  async sendInvite(to: string, organization: string, link: LinkResult): Promise<void> {
    await this.deliver(to, `You are invited to ${organization} on Xenon`, [
      `You have been invited to join ${organization} on Xenon.`,
      '',
      'Accept the invitation and choose a password here:',
      link.url,
      '',
      `The link works once and until ${link.expiresAt.toUTCString()}.`,
    ]);
  }

  private async deliver(to: string, subject: string, lines: string[]): Promise<void> {
    if (!this.transport) throw new Error('email is not configured');
    try {
      await this.transport.send({ to, subject, text: lines.join('\n') });
    } catch (err) {
      // The error, never the message: the message carries the link.
      log.warn(`Could not send "${subject}": ${(err as Error)?.message ?? err}`);
      throw new Error('the email could not be sent');
    }
  }
}
