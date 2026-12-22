import { configService, HttpServer } from '@config/env.config';
import { Logger } from '@config/logger.config';
import nodemailer, { Transporter } from 'nodemailer';

/**
 * Emails the team about WhatsApp instances that are, or may be, no longer working:
 *   - disconnections: logged out, banned, timed out, duplicate number, manual logout,
 *     reconnecting keeps failing;
 *   - warnings, while the instance still shows as connected: WhatsApp closed the session with
 *     error 500, or nothing has been received from WhatsApp for a long time while it is sending.
 * Transient drops that reconnect on their own are not reported.
 *
 * Disconnections are also reported to the CRM by the disconnect webhook
 * (instance-disconnect.notifier.ts). The email is sent whatever happens to that webhook and says
 * whether the CRM was notified: a failed webhook is exactly when the team most needs to know.
 *
 * The email includes the instance's webhook (CRM host, userid, dbname) so the customer can be
 * identified. Configured only through env: DISCONNECT_EMAIL_TO (comma-separated; empty disables
 * it), EMAIL_HOST, EMAIL_PORT, EMAIL_ID, EMAIL_PASSWORD. Fire-and-forget: it never throws, never
 * blocks the caller, and has timeouts so a slow mail server or DB cannot pile up work.
 */

export type DisconnectTrigger = 'whatsapp' | 'manual' | 'system';

export type DisconnectReasonType =
  | 'MANUAL_LOGOUT'
  | 'DUPLICATE_NUMBER'
  | 'RECONNECT_FAILED'
  // Warnings: the instance still shows as connected, but WhatsApp may not be serving it.
  | 'BAD_SESSION_WARNING'
  | 'NOT_RECEIVING';

const WARNING_TYPES: ReadonlySet<DisconnectReasonType> = new Set(['BAD_SESSION_WARNING', 'NOT_RECEIVING']);

// Warnings are emailed only: the instance is still connected, so the CRM must not be told otherwise.
export function isWarning(reasonType?: DisconnectReasonType): boolean {
  return !!reasonType && WARNING_TYPES.has(reasonType);
}

export type InstanceWebhookInfo = { url?: string | null; enabled?: boolean | null } | null;

// Outcome of the disconnect webhook to the CRM, shown in the email.
export type CrmNotification = {
  status: 'delivered' | 'retrying' | 'failed' | 'not_sent' | 'not_applicable';
  text: string;
};

export type DisconnectEmailInput = {
  instanceName: string;
  instanceId: string;
  ownerJid?: string | null;
  profileName?: string | null;
  connectionState?: string | null;
  trigger: DisconnectTrigger;
  statusCode?: number | null;
  reasonType?: DisconnectReasonType;
  // Extra facts for the email, e.g. last message received / sent.
  details?: [string, string][];
  // Looks up the instance's webhook (identifies the customer). Optional; failures are ignored.
  resolveWebhook?: () => Promise<InstanceWebhookInfo>;
  crm?: CrmNotification;
};

type Reason = { type: string; title: string; message: string; action: string; warning: boolean };

const logger = new Logger('InstanceDisconnectMailer');

const SMTP_TIMEOUT_MS = 15_000;
const WEBHOOK_LOOKUP_TIMEOUT_MS = 5_000;

// One problem can surface through more than one code path; email once per instance, type and
// CRM outcome (a later "CRM not notified" email for the same disconnect must still go out).
const DEDUPE_WINDOW_MS = 60_000;
const lastSentAt = new Map<string, number>();

let transporter: Transporter | null = null;

const RESCAN = 'Ask the customer to scan the QR code again to reconnect.';

const WHATSAPP_REASONS: Record<number, Omit<Reason, 'warning' | 'action'>> = {
  401: {
    type: 'LOGGED_OUT',
    title: 'Logged out by WhatsApp',
    message:
      'WhatsApp logged out this session (the device was removed from Linked Devices on the phone, or WhatsApp invalidated the session).',
  },
  403: {
    type: 'FORBIDDEN',
    title: 'Refused by WhatsApp',
    message: 'WhatsApp refused the connection. The number may be restricted or banned.',
  },
  408: {
    type: 'TIMED_OUT',
    title: 'Connection timed out',
    message: 'The connection to WhatsApp timed out and the session was closed.',
  },
};

function describe(input: DisconnectEmailInput): Reason {
  if (input.reasonType === 'BAD_SESSION_WARNING') {
    return {
      type: 'BAD_SESSION_WARNING',
      title: 'WhatsApp closed the session with error 500',
      message:
        'WhatsApp closed the session with error 500 (bad session). The WhatsApp server reconnected and the instance shows as connected, but after this error WhatsApp may stop delivering messages to it.',
      action:
        'Check that the instance still receives messages (ask the customer to send a test message). If nothing arrives, restart the instance; if that does not help, re-scan the QR code.',
      warning: true,
    };
  }
  if (input.reasonType === 'NOT_RECEIVING') {
    return {
      type: 'NOT_RECEIVING',
      title: 'Connected, but nothing is being received',
      message:
        'The instance shows as connected and is sending messages, but nothing has been received from WhatsApp: no incoming messages and no delivery or read receipts.',
      action:
        'Ask the customer to send a test message to this number. If it does not arrive, restart the instance; if that does not help, re-scan the QR code.',
      warning: true,
    };
  }
  if (input.reasonType === 'MANUAL_LOGOUT') {
    return {
      type: 'MANUAL_LOGOUT',
      title: 'Logged out through the API',
      message: 'The instance was disconnected through the logout API.',
      action: RESCAN,
      warning: false,
    };
  }
  if (input.reasonType === 'DUPLICATE_NUMBER') {
    return {
      type: 'DUPLICATE_NUMBER',
      title: 'Number connected on another instance',
      message: 'This number is already connected on another instance, so this instance was disconnected.',
      action: 'Check which instance this number should be connected on.',
      warning: false,
    };
  }
  if (input.reasonType === 'RECONNECT_FAILED') {
    return {
      type: 'RECONNECT_FAILED',
      title: 'Reconnecting keeps failing',
      message: 'The connection to WhatsApp was lost and could not be restored automatically.',
      action:
        'Reconnection is still being retried. If it does not come back, restart the instance or re-scan the QR code.',
      warning: false,
    };
  }

  const known = input.statusCode != null ? WHATSAPP_REASONS[input.statusCode] : undefined;
  return {
    ...(known ?? {
      type: 'CLOSED_BY_WHATSAPP',
      title: 'Closed by WhatsApp',
      message: `WhatsApp closed the session (code ${input.statusCode ?? 'unknown'}).`,
    }),
    action: RESCAN,
    warning: false,
  };
}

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

async function lookupWebhook(input: DisconnectEmailInput): Promise<InstanceWebhookInfo> {
  if (!input.resolveWebhook) {
    return null;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(input.resolveWebhook),
      new Promise<InstanceWebhookInfo>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), WEBHOOK_LOOKUP_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    logger.warn({
      message: 'disconnect email: webhook lookup failed',
      instance: input.instanceName,
      error: error?.message,
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Customer identification from the instance's webhook URL (CRM host + userid + dbname).
function customerRows(webhook: InstanceWebhookInfo): [string, string][] {
  if (!webhook?.url) {
    return [['Webhook', 'No webhook configured for this instance']];
  }

  let host = '-';
  let userid = '-';
  let dbname = '-';
  try {
    const url = new URL(webhook.url);
    host = url.host;
    userid = url.searchParams.get('userid') ?? '-';
    dbname = url.searchParams.get('dbname') ?? '-';
  } catch {
    // keep defaults; the raw URL is still shown
  }

  return [
    ['CRM host', host],
    ['CRM user id', userid],
    ['CRM database', dbname],
    ['Webhook URL', webhook.url],
    ['Webhook enabled', webhook.enabled == null ? '-' : webhook.enabled ? 'Yes' : 'No'],
  ];
}

function section(title: string, rows: [string, unknown][]): string {
  const body = rows
    .map(
      ([label, value]) => `
        <tr>
          <td style="padding:8px 12px;width:170px;color:#555;font-weight:bold;border-bottom:1px solid #eee;vertical-align:top">${escapeHtml(label)}</td>
          <td style="padding:8px 12px;color:#111;border-bottom:1px solid #eee;word-break:break-all">${escapeHtml(value)}</td>
        </tr>`,
    )
    .join('');
  return `
      <tr><td style="padding:20px 24px 6px;font-size:13px;letter-spacing:.5px;text-transform:uppercase;color:#888">${escapeHtml(title)}</td></tr>
      <tr><td style="padding:0 24px"><table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px">${body}</table></td></tr>`;
}

function buildEmail(input: DisconnectEmailInput, webhook: InstanceWebhookInfo) {
  const reason = describe(input);
  const number = input.ownerJid ? input.ownerJid.split('@')[0].split(':')[0] : null;
  const now = `${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false })} IST`;
  const server = configService.get<HttpServer>('SERVER').URL;
  const customer = customerRows(webhook);
  const crm = customer.find(([label]) => label === 'CRM host')?.[1];
  const crmFailed = input.crm?.status === 'failed';

  const label = reason.warning ? 'WhatsApp warning' : 'WhatsApp disconnected';
  const color = reason.warning ? '#b26a00' : '#c62828';
  const subject =
    `${label}: ${input.instanceName}${number ? ` (${number})` : ''}${crm ? ` - ${crm}` : ''} - ${reason.type}` +
    (crmFailed ? ' - CRM NOT NOTIFIED' : '');

  // When the CRM was not told, it may still show the instance as connected.
  let action = reason.action;
  if (input.crm?.status === 'failed' || input.crm?.status === 'not_sent') {
    action = `The CRM was NOT notified of this disconnection and may still show the instance as connected. ${action}`;
  } else if (input.crm?.status === 'retrying') {
    action = `The CRM has not been notified yet (retrying). ${action}`;
  }

  if (input.crm) {
    customer.push(['CRM notified', input.crm.text]);
  }

  const what: [string, unknown][] = [
    ['Reason', `${reason.title} (${reason.type})`],
    ['Details', reason.message],
    ['Status code', input.statusCode],
    ['Triggered by', input.trigger],
    ...(input.details ?? []),
    ['Time', now],
  ];
  const instance: [string, unknown][] = [
    ['Instance', input.instanceName],
    ['Instance ID', input.instanceId],
    ['Phone number', number],
    ['Profile name', input.profileName],
    ['Current state', input.connectionState],
    ['Server', server],
  ];

  const text = [
    `${label}: ${reason.title}`,
    '',
    'ACTION NEEDED',
    action,
    '',
    'CUSTOMER (webhook)',
    ...customer.map(([l, v]) => `${l}: ${v}`),
    '',
    'INSTANCE',
    ...instance.map(([l, v]) => `${l}: ${v ?? '-'}`),
    '',
    'WHAT HAPPENED',
    ...what.map(([l, v]) => `${l}: ${v ?? '-'}`),
  ].join('\n');

  const html = `
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 0;font-family:Arial,Helvetica,sans-serif">
  <tr><td align="center">
    <table width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e3e5e8">
      <tr><td style="background:${color};padding:18px 24px;color:#ffffff">
        <div style="font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.9">${escapeHtml(label)}</div>
        <div style="font-size:20px;font-weight:bold;margin-top:4px">${escapeHtml(reason.title)}</div>
        <div style="font-size:14px;margin-top:6px">${escapeHtml(input.instanceName)}${number ? ` &middot; ${escapeHtml(number)}` : ''}${crm ? ` &middot; ${escapeHtml(crm)}` : ''}</div>
      </td></tr>
      <tr><td style="padding:18px 24px 0">
        <div style="background:#fff8e1;border-left:4px solid ${color};padding:12px 14px;font-size:14px;color:#333">
          <b>Action needed:</b> ${escapeHtml(action)}
        </div>
      </td></tr>
      ${section('Customer (from webhook)', customer)}
      ${section('Instance', instance)}
      ${section('What happened', what)}
      <tr><td style="padding:20px 24px;font-size:12px;color:#999">Sent automatically by the WhatsApp server (${escapeHtml(server)}).</td></tr>
    </table>
  </td></tr>
</table>`;

  return { subject, text, html };
}

async function deliver(smtp: Transporter, to: string[], input: DisconnectEmailInput): Promise<void> {
  const webhook = await lookupWebhook(input);
  const { subject, text, html } = buildEmail(input, webhook);
  await smtp.sendMail({ from: `"WhatsApp Monitor" <${process.env.EMAIL_ID?.trim()}>`, to, subject, text, html });
  logger.log({
    message: 'disconnect email sent',
    instance: input.instanceName,
    reason: input.reasonType ?? input.statusCode,
    crm: input.crm?.status,
    to,
  });
}

/**
 * Fire-and-forget: returns immediately, never throws, never rejects.
 */
export function sendDisconnectEmail(input: DisconnectEmailInput): void {
  try {
    const to = recipients();
    if (to.length === 0) {
      return;
    }

    const now = Date.now();
    const key = `${input.instanceId}:${input.reasonType ?? input.statusCode ?? ''}:${input.crm?.status ?? ''}`;
    const previous = lastSentAt.get(key);
    if (previous && now - previous < DEDUPE_WINDOW_MS) {
      return;
    }

    const smtp = getTransporter();
    if (!smtp) {
      logger.warn('disconnect email NOT sent: EMAIL_HOST / EMAIL_ID / EMAIL_PASSWORD not configured');
      return;
    }

    if (lastSentAt.size >= 1000) {
      for (const [id, sentAt] of lastSentAt) {
        if (now - sentAt >= DEDUPE_WINDOW_MS) {
          lastSentAt.delete(id);
        }
      }
    }
    lastSentAt.set(key, now);

    deliver(smtp, to, input).catch((error) =>
      logger.error({ message: 'disconnect email FAILED', instance: input.instanceName, error: error?.message }),
    );
  } catch (error) {
    logger.error({ message: 'disconnect email could not be sent', error: error?.message });
  }
}
