import { Logger } from '@config/logger.config';
import nodemailer, { Transporter } from 'nodemailer';

/**
 * Emails the team after a disconnect webhook has been delivered to the CRM.
 *
 * Configured only through env: EMAIL_HOST, EMAIL_PORT, EMAIL_ID, EMAIL_PASSWORD and
 * DISCONNECT_EMAIL_TO (comma-separated recipients; empty disables it). Like the webhook it is
 * fire-and-forget: it never throws, and SMTP timeouts keep a slow server from piling up work.
 */

export type DisconnectEmailDetails = {
  userid: string | null;
  dbname: string | null;
  instance: string;
  server_url: string;
  date_time: string;
  sender: string | null;
  data: {
    instanceId: string;
    number: string | null;
    profileName: string | null;
    trigger: string;
    reasonType: string;
    statusReason: number;
    message: string;
  };
};

const logger = new Logger('InstanceDisconnectMailer');

const SMTP_TIMEOUT_MS = 15_000;

let transporter: Transporter | null = null;

function recipients(): string[] {
  return (process.env.DISCONNECT_EMAIL_TO ?? '')
    .split(',')
    .map((address) => address.trim())
    .filter(Boolean);
}

function getTransporter(): Transporter | null {
  if (transporter) {
    return transporter;
  }

  const host = process.env.EMAIL_HOST?.trim();
  const user = process.env.EMAIL_ID?.trim();
  const pass = process.env.EMAIL_PASSWORD;
  if (!host || !user || !pass) {
    return null;
  }

  const port = Number(process.env.EMAIL_PORT) || 587;
  transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465, // 587 upgrades to TLS with STARTTLS
    auth: { user, pass },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  });
  return transporter;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '-')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toIst(iso: string | Date): string {
  return `${new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })} IST`;
}

function buildEmail(details: DisconnectEmailDetails, delivery: { url: string; attempt: number; at: Date }) {
  const { data } = details;

  // Credentials or query parameters must not end up in an email.
  let deliveredTo = delivery.url;
  try {
    const url = new URL(delivery.url);
    deliveredTo = `${url.origin}${url.pathname}`;
  } catch {
    // keep as is
  }

  const rows: [string, unknown][] = [
    ['Instance', details.instance],
    ['Instance ID', data.instanceId],
    ['Phone number', data.number],
    ['Profile name', data.profileName],
    ['Reason', data.reasonType],
    ['Details', data.message],
    ['Status code', data.statusReason],
    ['Triggered by', data.trigger],
    ['Disconnected at', toIst(details.date_time)],
    ['CRM tenant', `userid=${details.userid ?? '-'}, dbname=${details.dbname ?? '-'}`],
    ['Server', details.server_url],
    ['CRM webhook', `Delivered at ${toIst(delivery.at)} (attempt ${delivery.attempt}) to ${deliveredTo}`],
  ];

  const subject = `WhatsApp disconnected: ${details.instance}${data.number ? ` (${data.number})` : ''} - ${data.reasonType}`;

  const text = rows.map(([label, value]) => `${label}: ${value ?? '-'}`).join('\n');

  const html = `
<p>A WhatsApp instance was disconnected. The CRM has been notified.</p>
<table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">
${rows.map(([label, value]) => `  <tr><th align="left" style="background:#f3f3f3">${escapeHtml(label)}</th><td>${escapeHtml(value)}</td></tr>`).join('\n')}
</table>`;

  return { subject, text, html };
}

/**
 * Fire-and-forget: returns immediately, never throws, never rejects.
 */
export function sendDisconnectEmail(
  details: DisconnectEmailDetails,
  delivery: { url: string; attempt: number; at: Date },
): void {
  try {
    const to = recipients();
    if (to.length === 0) {
      return;
    }

    const smtp = getTransporter();
    if (!smtp) {
      logger.warn('disconnect email NOT sent: EMAIL_HOST / EMAIL_ID / EMAIL_PASSWORD not configured');
      return;
    }

    const { subject, text, html } = buildEmail(details, delivery);

    smtp
      .sendMail({ from: `"WhatsApp Monitor" <${process.env.EMAIL_ID?.trim()}>`, to, subject, text, html })
      .then(() => logger.log({ message: 'disconnect email sent', instance: details.instance, to }))
      .catch((error) =>
        logger.error({ message: 'disconnect email FAILED', instance: details.instance, error: error?.message }),
      );
  } catch (error) {
    logger.error({ message: 'disconnect email could not be sent', error: error?.message });
  }
}
