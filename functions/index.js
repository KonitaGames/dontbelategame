const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const logger = require('firebase-functions/logger');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { createHash } = require('crypto');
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
const MIN_FILL_MS = 3000;
const MAX_PAGE_AGE_MS = 24 * 60 * 60 * 1000;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
// Searched for by the Cloud Monitoring alert policy; keep it unchanged.
const QUOTA_LOG_MARKER = 'RESEND_QUOTA_EXCEEDED';

const DEFAULT_SUBJECTS = {
  contact: 'New contact message',
  pilot: 'New pilot request',
  quote: 'New quote request',
  careers: 'New careers message',
  waitlist: 'New app waitlist signup',
};

// Fields each form always sends when filled in on the site. Bots posting directly
// to the function usually leave some of them out.
const REQUIRED_FIELDS = {
  contact: ['name', 'email', 'role', 'topic', 'message', 'consent'],
  pilot: ['name', 'email', 'role', 'zip', 'consent'],
  quote: ['name', 'email', 'role', 'zip', 'planType', 'students', 'consent'],
  careers: ['name', 'email', 'message'],
  waitlist: ['email'],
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

// Returns why a submission looks automated, or null when it looks like a person.
// `_ts` is the page-load time in milliseconds, set by the page's script.
function blockReason(body, fields, formType) {
  const missing = REQUIRED_FIELDS[formType].find((key) => !fields[key]);
  if (missing) return `missing ${missing}`;
  const loadedAt = Number(body._ts);
  if (!body._ts || !Number.isFinite(loadedAt)) return 'no page timestamp';
  const age = Date.now() - loadedAt;
  if (age < MIN_FILL_MS) return 'sent too fast';
  if (age > MAX_PAGE_AGE_MS) return 'page timestamp too old';
  return null;
}

// Counts submissions per IP (stored only as a hash) in hourly windows. Returns true
// once an IP goes over the limit. Lets the submission through if Firestore fails.
async function overRateLimit(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.ip || '';
  if (!ip) return false;
  const ref = getFirestore().collection('rateLimits').doc(createHash('sha256').update(ip).digest('hex'));
  try {
    return await getFirestore().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = Date.now();
      const data = snap.exists ? snap.data() : null;
      if (!data || now - data.windowStart >= RATE_LIMIT_WINDOW_MS) {
        tx.set(ref, { windowStart: now, count: 1 });
        return false;
      }
      tx.update(ref, { count: FieldValue.increment(1) });
      return data.count + 1 > RATE_LIMIT_MAX;
    });
  } catch (err) {
    logger.error('Rate limit check failed', err);
    return false;
  }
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

    if (fields.email && !EMAIL_RE.test(fields.email)) {
      res.status(400).json({ ok: false, error: 'A valid email is required' });
      return;
    }

    // Likely bots get the same success reply as people, so they don't retry, but
    // nothing is saved or emailed.
    const reason = blockReason(body, fields, formType) || (await overRateLimit(req) ? 'rate limited' : null);
    if (reason) {
      logger.info('Blocked form submission', { reason, formType });
      res.json({ ok: true });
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
      // Saved before the spam checks existed and missing a field every real form sends.
      const required = REQUIRED_FIELDS[data.formType] || REQUIRED_FIELDS.contact;
      if (required.some((key) => !(data.fields || {})[key])) {
        await doc.ref.update({ emailStatus: 'spam' }).catch((err) => logger.error('Failed to mark spam', err));
        continue;
      }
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
