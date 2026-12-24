const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { Resend } = require('resend');

initializeApp();

const REGION = 'us-central1';
const TO_ADDRESS = 'support@dontbelategame.com';
const FROM_ADDRESS = "Don't Be Late! Forms <forms@dontbelategame.com>";
const MAX_FIELDS = 30;
const MAX_LENGTH = 5000;
const MAX_EMAIL_ATTEMPTS = 24;
const RETRY_BATCH = 50;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const QUOTA_ALERT_DOC = 'alerts/resendQuota';
// Searched for by the Cloud Monitoring alert policy; keep it unchanged.
const QUOTA_LOG_MARKER = 'RESEND_QUOTA_EXCEEDED';

const DEFAULT_SUBJECTS = {
  contact: 'New contact message',
  pilot: 'New pilot request',
  quote: 'New quote request',
  careers: 'New careers message',
  waitlist: 'New app waitlist signup',
};

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Keeps string fields only, trimmed and length-capped; drops underscore-prefixed control fields.
function cleanFields(body) {
  const fields = {};
  for (const [key, value] of Object.entries(body).slice(0, MAX_FIELDS)) {
    if (key.startsWith('_') || typeof value !== 'string') continue;
    fields[key.slice(0, 64)] = value.trim().slice(0, MAX_LENGTH);
  }
  return fields;
}

function renderEmail(fields) {
  const rows = Object.entries(fields)
    .filter(([key]) => key !== 'formType')
    .map(([key, value]) =>
      `<tr><td style="padding:6px 12px;font-weight:bold;vertical-align:top">${escapeHtml(key)}</td>` +
      `<td style="padding:6px 12px;white-space:pre-wrap">${escapeHtml(value)}</td></tr>`)
    .join('');
  return `<table style="font-family:sans-serif;font-size:14px;border-collapse:collapse">${rows}</table>`;
}

// Error thrown when Resend refuses to send. `quota` is 'daily' or 'monthly' when the
// account's sending limit was reached, otherwise null.
class SendError extends Error {
  constructor(message, quota) {
    super(message);
    this.quota = quota;
  }
}

function quotaKind(error) {
  const text = `${error.name || ''} ${error.message || ''}`.toLowerCase();
  if (!text.includes('quota')) return null;
  return text.includes('month') ? 'monthly' : 'daily';
}

async function sendEmail({ to = TO_ADDRESS, replyTo, subject, html }) {
  const resend = new Resend(process.env.RESEND_API_KEY);
  const { error } = await resend.emails.send({
    from: FROM_ADDRESS,
    to,
    replyTo,
    subject: subject.slice(0, 200),
    html,
  });
  if (error) throw new SendError(error.message || error.name || 'Send failed', quotaKind(error));
}

function sendSubmissionEmail(fields, subject) {
  return sendEmail({
    replyTo: fields.email,
    subject: `${subject} from ${fields.name || fields.email}`,
    html: renderEmail(fields),
  });
}

// Records that the sending limit was hit: writes the log line the Cloud Monitoring alert
// watches for, and counts delayed responses for the daily quotaReport email.
async function recordQuotaHit(kind) {
  logger.error(`${QUOTA_LOG_MARKER}: Resend ${kind} sending limit reached; form emails are delayed`);
  const ref = getFirestore().doc(QUOTA_ALERT_DOC);
  await getFirestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const current = snap.exists ? snap.data() : null;
    if (!current || current.notified) {
      tx.set(ref, { hitAt: FieldValue.serverTimestamp(), kind, delayedCount: 1, notified: false });
    } else {
      tx.update(ref, {
        delayedCount: FieldValue.increment(1),
        ...(kind === 'monthly' ? { kind } : {}),
      });
    }
  });
}

// Marks a stored submission after a send attempt. Never throws.
async function markEmailResult(ref, err, attempts) {
  if (!ref) return;
  try {
    if (!err) {
      await ref.update({ emailStatus: 'sent', emailAttempts: attempts, emailError: FieldValue.delete() });
    } else {
      await ref.update({
        emailStatus: 'failed',
        emailAttempts: attempts,
        emailError: err.quota ? 'quota' : String(err.message).slice(0, 300),
      });
    }
  } catch (updateErr) {
    logger.error('Failed to update email status', updateErr);
  }
}

exports.submitForm = onRequest(
  {
    region: REGION,
    cors: [
      'https://www.dontbelategame.com',
      'https://dontbelategame.com',
      'http://localhost:8000',
      'http://127.0.0.1:8000',
    ],
    secrets: ['RESEND_API_KEY'],
  },
  async (req, res) => {
    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'Method not allowed' });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};

    // Bots fill the hidden _gotcha field; pretend success so they don't retry.
    if (body._gotcha) {
      res.json({ ok: true });
      return;
    }

    const fields = cleanFields(body);
    const formType = DEFAULT_SUBJECTS[fields.formType] ? fields.formType : 'contact';

    // The waitlist only asks for an email; every other form also needs a name.
    if (!fields.email || !EMAIL_RE.test(fields.email)) {
      res.status(400).json({ ok: false, error: 'A valid email is required' });
      return;
    }
    if (formType !== 'waitlist' && !fields.name) {
      res.status(400).json({ ok: false, error: 'Name is required' });
      return;
    }
    const subject = typeof body._subject === 'string' && body._subject.trim()
      ? body._subject.trim().slice(0, 150)
      : DEFAULT_SUBJECTS[formType];

    let ref = null;
    try {
      ref = await getFirestore().collection('formSubmissions').add({
        fields,
        formType,
        email: fields.email,
        subject,
        emailStatus: 'pending',
        emailAttempts: 0,
        createdAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      logger.error('Failed to save form submission', err);
    }

    let sendErr = null;
    try {
      await sendSubmissionEmail(fields, subject);
    } catch (err) {
      sendErr = err;
      logger.error('Failed to send form email', err);
      if (err.quota) {
        try { await recordQuotaHit(err.quota); } catch (alertErr) { logger.error('Failed to record quota hit', alertErr); }
      }
    }
    await markEmailResult(ref, sendErr, 1);

    // The response is kept if it was saved or emailed; only fail when both went wrong.
    if (!ref && sendErr) {
      res.status(502).json({ ok: false, error: 'Could not send message' });
      return;
    }
    res.json({ ok: true });
  }
);

// Re-sends emails that failed earlier (for example while over the sending limit).
exports.retryFailedEmails = onSchedule(
  { schedule: 'every 60 minutes', region: REGION, secrets: ['RESEND_API_KEY'] },
  async () => {
    const snap = await getFirestore().collection('formSubmissions')
      .where('emailStatus', '==', 'failed')
      .limit(RETRY_BATCH * 4)
      .get();
    const due = snap.docs
      .filter((doc) => (doc.get('emailAttempts') || 0) < MAX_EMAIL_ATTEMPTS)
      .slice(0, RETRY_BATCH);

    let sent = 0;
    for (const doc of due) {
      const data = doc.data();
      const attempts = (data.emailAttempts || 0) + 1;
      try {
        await sendSubmissionEmail(data.fields || {}, data.subject || DEFAULT_SUBJECTS[data.formType] || DEFAULT_SUBJECTS.contact);
        await markEmailResult(doc.ref, null, attempts);
        sent += 1;
      } catch (err) {
        await markEmailResult(doc.ref, err, attempts);
        // Still over the limit: stop for now and try again next hour.
        if (err.quota) break;
      }
    }
    logger.info(`retryFailedEmails: ${sent} of ${due.length} failed emails re-sent`);
  }
);

// Each morning, emails a summary if the sending limit was hit since the last report.
exports.quotaReport = onSchedule(
  { schedule: 'every day 09:00', timeZone: 'America/New_York', region: REGION, secrets: ['RESEND_API_KEY'] },
  async () => {
    const ref = getFirestore().doc(QUOTA_ALERT_DOC);
    const snap = await ref.get();
    if (!snap.exists || snap.get('notified')) return;

    const { kind = 'daily', delayedCount = 0, hitAt } = snap.data();
    const when = hitAt && hitAt.toDate
      ? hitAt.toDate().toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })
      : 'recently';
    const limit = kind === 'monthly' ? 'monthly limit of 3,000 emails' : 'daily limit of 100 emails';
    const html = `
      <div style="font-family:sans-serif;font-size:15px;line-height:1.6;color:#0f172a;max-width:560px">
        <p>The website forms reached Resend's free <strong>${limit}</strong> on ${escapeHtml(when)} (Eastern).</p>
        <p><strong>${delayedCount}</strong> form ${delayedCount === 1 ? 'response was' : 'responses were'} delayed.
        Nothing was lost: every response is saved in Firebase (Firestore &rarr; formSubmissions), and delayed
        emails are re-sent automatically every hour once sending works again.</p>
        <p>If this keeps happening, consider upgrading Resend. The paid plan raises the limit to 50,000 emails
        a month and removes the daily cap: <a href="https://resend.com/pricing">resend.com/pricing</a></p>
      </div>`;

    try {
      await sendEmail({ subject: "Don't Be Late! forms: email limit reached", html });
    } catch (err) {
      logger.error('quotaReport: could not send the summary yet', err);
      return;
    }
    await ref.update({ notified: true, notifiedAt: FieldValue.serverTimestamp() });
  }
);
