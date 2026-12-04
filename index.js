import fs from 'node:fs/promises';
import express from 'express';
import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcodeTerminal from 'qrcode-terminal';
import { useRedisAuthState } from './redisAuth.js';

const PORT = Number(process.env.PORT) || 3001;
const STORE_URL = (
  process.env.STORE_URL || 'https://matjar-alarnab.vercel.app'
).replace(/\/+$/, '');
const RESET_SECRET = process.env.RESET_SECRET || 'arnab2026';

const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
const UPSTASH_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const REDIS_PREFIX = process.env.REDIS_PREFIX || 'matjar_alarnab:';

const logger = pino({ level: 'silent' });
const processedIds = new Set();

let sock = null;
let qrCodeDataUrl = null;
let connectionStatus = 'starting'; // starting | qr | open | closed
let authControl = null;
let lastMessagesCount = 0;

// ---------- Status reporting & owner alerts ----------
const SELF_URL = (
  process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || ''
).replace(/\/+$/, '');
const DISCONNECT_ALERT_DELAY_MS = 3 * 60 * 1000;
let outageAlertSent = false;
let disconnectTimer = null;

async function reportStatus(status, alert = false) {
  try {
    const res = await fetch(`${STORE_URL}/api/webhooks/gateway-status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-gateway-secret': RESET_SECRET,
      },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ status, alert, gateway_url: SELF_URL }),
    });
    const data = await res.json().catch(() => ({}));
    if (alert) {
      console.log(
        data?.alerted
          ? `🔔 تم إرسال تنبيه للمالك (${status})`
          : `ℹ️ لم يُرسل تنبيه المالك (${status}) — اربط تيليجرام بالأمر /owner`
      );
    }
  } catch (err) {
    console.warn('⚠️ تعذر إبلاغ المتجر بحالة البوابة:', err.message);
  }
}

function alertOutage(status) {
  if (outageAlertSent) return;
  outageAlertSent = true;
  reportStatus(status, true);
}

function onConnected() {
  if (disconnectTimer) {
    clearTimeout(disconnectTimer);
    disconnectTimer = null;
  }
  // Tell the owner it recovered only if we previously alerted about an outage
  reportStatus('open', outageAlertSent);
  outageAlertSent = false;
}

function onTemporaryDisconnect() {
  if (disconnectTimer || outageAlertSent) return;
  disconnectTimer = setTimeout(() => {
    disconnectTimer = null;
    if (connectionStatus !== 'open') alertOutage('closed');
  }, DISCONNECT_ALERT_DELAY_MS);
}

function unwrapMessage(raw) {
  let m = raw;
  for (let i = 0; i < 4 && m; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.deviceSentMessage?.message) m = m.deviceSentMessage.message;
    else break;
  }
  return m;
}

function extractMessageText(msg) {
  const m = unwrapMessage(msg?.message);
  if (!m) return '';
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption;
  if (m.buttonsResponseMessage?.selectedDisplayText) {
    return m.buttonsResponseMessage.selectedDisplayText;
  }
  if (m.listResponseMessage?.title) return m.listResponseMessage.title;

  const loc = m.locationMessage || m.liveLocationMessage;
  if (loc && loc.degreesLatitude != null && loc.degreesLongitude != null) {
    const mapUrl = `https://maps.google.com/?q=${loc.degreesLatitude},${loc.degreesLongitude}`;
    const extra = [loc.name, loc.address].filter(Boolean).join(' - ');
    return extra ? `${mapUrl} (${extra})` : mapUrl;
  }
  return '';
}

function extractSenderPhone(msg) {
  const rawJid =
    msg?.key?.remoteJidAlt || msg?.key?.senderPn || msg?.key?.remoteJid || '';
  return rawJid.split('@')[0].split(':')[0];
}

async function initAuthState() {
  if (UPSTASH_URL && UPSTASH_TOKEN) {
    console.log('💾 استخدام Upstash Redis لحفظ جلسة واتساب السحابية');
    return useRedisAuthState(UPSTASH_URL, UPSTASH_TOKEN, REDIS_PREFIX);
  }
  console.log('💾 استخدام مجلد auth_info المحلي لحفظ جلسة واتساب');
  const fileAuth = await useMultiFileAuthState('./auth_info');
  return {
    ...fileAuth,
    clearAll: async () => {
      await fs.rm('./auth_info', { recursive: true, force: true });
    },
  };
}

async function startWhatsApp() {
  try {
    connectionStatus = 'starting';
    authControl = await initAuthState();
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      logger,
      auth: authControl.state,
      browser: ['Matjar Alarnab Bot', 'Chrome', '120.0'],
    });

    sock.ev.on('creds.update', authControl.saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        connectionStatus = 'qr';
        qrCodeDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
        console.log('\n📱 تم توليد رمز QR — افتح صفحة البوابة في المتصفح أو امسحه أدناه:\n');
        qrcodeTerminal.generate(qr, { small: true });
        alertOutage('qr');
      }

      if (connection === 'open') {
        connectionStatus = 'open';
        qrCodeDataUrl = null;
        console.log(`\n✅ تم ربط واتساب بنجاح! متصل بالمتجر: ${STORE_URL}\n`);
        onConnected();
      }

      if (connection === 'close') {
        connectionStatus = 'closed';
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        if (shouldReconnect) {
          console.log('⚠️ انقطع الاتصال مؤقتاً، إعادة الاتصال خلال 3 ثوانٍ...');
          onTemporaryDisconnect();
          setTimeout(() => startWhatsApp(), 3000);
        } else {
          console.log('❌ تم تسجيل الخروج من واتساب. افتح /reset لإعادة المسح.');
          qrCodeDataUrl = null;
          connectionStatus = 'logged_out';
          alertOutage('logged_out');
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        try {
          const msgId = msg?.key?.id;
          const remoteJid = msg?.key?.remoteJid || '';
          if (!msgId || processedIds.has(msgId)) continue;
          processedIds.add(msgId);
          if (processedIds.size > 500) {
            const first = processedIds.values().next().value;
            processedIds.delete(first);
          }

          if (msg.key.fromMe) continue;
          if (
            !remoteJid ||
            remoteJid.endsWith('@g.us') ||
            remoteJid === 'status@broadcast' ||
            remoteJid.endsWith('@newsletter')
          ) {
            continue;
          }

          const text = extractMessageText(msg).trim();
          if (!text) continue;

          const senderPhone = extractSenderPhone(msg);
          console.log(`📩 [${senderPhone}]: ${text}`);

          await sock.sendPresenceUpdate('composing', remoteJid);

          const response = await fetch(`${STORE_URL}/api/webhooks/whatsapp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(25000),
            body: JSON.stringify({
              from: senderPhone,
              text,
              skip_send: true,
            }),
          });

          const data = await response.json().catch(() => ({}));
          await sock.sendPresenceUpdate('paused', remoteJid);

          if (response.ok && data?.reply) {
            await sock.sendMessage(remoteJid, { text: data.reply });
            lastMessagesCount += 1;
            console.log(`✅ تم الرد على ${senderPhone}`);
          } else {
            console.error('❌ رد غير صالح من المتجر:', response.status, data);
            await sock.sendMessage(remoteJid, {
              text: '⚠️ عذراً، حدث تأخير مؤقت في المتجر. يرجى إعادة إرسال رسالتك بعد لحظة.',
            });
          }
        } catch (err) {
          console.error('❌ خطأ أثناء معالجة الرسالة:', err.message);
          try {
            await sock.sendPresenceUpdate('paused', remoteJid);
          } catch {}
        }
      }
    });
  } catch (err) {
    console.error('❌ خطأ في بدء اتصال واتساب:', err.message);
    setTimeout(() => startWhatsApp(), 5000);
  }
}

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'matjar-alarnab-whatsapp-gateway',
    whatsapp: connectionStatus,
    store_url: STORE_URL,
    redis_enabled: Boolean(UPSTASH_URL && UPSTASH_TOKEN),
    messages_replied: lastMessagesCount,
  });
});

function normalizePhoneDigits(rawPhone) {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('09') && digits.length === 10) return '963' + digits.slice(1);
  if (digits.startsWith('9') && digits.length === 9) return '963' + digits;
  if (digits.startsWith('05') && digits.length === 10) return '971' + digits.slice(1);
  return digits;
}

app.post('/send-invoice', async (req, res) => {
  const secret = req.headers['x-gateway-secret'] || req.body?.secret || '';
  if (secret !== RESET_SECRET) {
    return res.status(403).json({ ok: false, reason: 'unauthorized' });
  }
  if (!sock || connectionStatus !== 'open') {
    return res.status(503).json({ ok: false, reason: 'whatsapp_not_connected' });
  }

  const digits = normalizePhoneDigits(req.body?.phone);
  const message = String(req.body?.message || '').trim();
  if (!digits || !message) {
    return res.status(400).json({ ok: false, reason: 'missing_phone_or_message' });
  }

  try {
    const jid = `${digits}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text: message });
    lastMessagesCount += 1;
    console.log(`🧾 تم إرسال فاتورة إلى ${digits}`);
    res.json({ ok: true, to: digits });
  } catch (err) {
    console.error('❌ فشل إرسال الفاتورة:', err.message);
    res.status(500).json({ ok: false, reason: err.message });
  }
});

app.get('/reset', async (req, res) => {
  if (req.query.secret !== RESET_SECRET) {
    return res.status(403).send('رمز إعادة الضبط غير صحيح');
  }
  if (authControl?.clearAll) {
    await authControl.clearAll();
  }
  if (sock) {
    try {
      sock.end();
    } catch {}
  }
  qrCodeDataUrl = null;
  setTimeout(() => startWhatsApp(), 1000);
  res.redirect('/');
});

app.get('/', (_req, res) => {
  const isConnected = connectionStatus === 'open';
  const statusBadge = isConnected
    ? `<span style="background:#dcfce7;color:#166534;padding:8px 18px;border-radius:99px;font-weight:bold;">✅ متصل بالواتساب ويعمل مع متجر الأرنب</span>`
    : connectionStatus === 'qr'
      ? `<span style="background:#fef9c3;color:#854d0e;padding:8px 18px;border-radius:99px;font-weight:bold;">⏳ بانتظار مسح رمز الـ QR من هاتفك</span>`
      : `<span style="background:#fee2e2;color:#991b1b;padding:8px 18px;border-radius:99px;font-weight:bold;">🔄 جاري الاتصال بالسيرفر...</span>`;

  const qrSection =
    qrCodeDataUrl && !isConnected
      ? `<div style="margin:24px auto;padding:20px;background:#fff;border-radius:16px;box-shadow:0 4px 20px rgba(0,0,0,0.08);display:inline-block;">
           <img src="${qrCodeDataUrl}" alt="WhatsApp QR Code" style="width:280px;height:280px;display:block;" />
           <p style="margin:12px 0 0;color:#475569;font-size:14px;">افتح واتساب على هاتفك ⬅ الأجهزة المرتبطة ⬅ ربط جهاز وامسح الكود</p>
         </div>`
      : isConnected
        ? `<div style="margin:24px auto;padding:24px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:16px;max-width:440px;">
             <h3 style="margin:0 0 8px;color:#166534;">البوت شغال بنجاح! 🐰🥬</h3>
             <p style="margin:0;color:#15803d;font-size:14px;">الرسائل تُرسل تلقائياً إلى متجرك: <strong>${STORE_URL}</strong><br/>الردود المرسلة منذ التشغيل: ${lastMessagesCount}</p>
           </div>`
        : `<p style="margin:24px;color:#64748b;">يرجى الانتظار بضع ثوانٍ، يتم تجهيز الكود...</p>`;

  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${!isConnected ? '<meta http-equiv="refresh" content="5" />' : ''}
  <title>بوابة متجر الأرنب للواتساب</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f6f8f4; color: #1c241e; text-align: center; padding: 40px 20px; margin: 0; }
    .container { max-width: 620px; margin: 0 auto; background: #ffffff; padding: 36px 24px; border-radius: 20px; box-shadow: 0 10px 30px rgba(20,83,45,0.08); }
    h1 { margin: 0 0 16px; font-size: 24px; color: #14532d; }
    .btn { display: inline-block; margin: 14px 6px 0; padding: 10px 18px; background: #15803d; color: #fff; text-decoration: none; border-radius: 10px; font-size: 14px; font-weight: bold; }
    .btn-outline { background: #eef4eb; color: #14532d; }
  </style>
</head>
<body>
  <div class="container">
    <h1>🐰 بوابة متجر الأرنب للواتساب (Render)</h1>
    <div style="margin: 16px 0;">${statusBadge}</div>
    ${qrSection}
    <div>
      <a href="${STORE_URL}" target="_blank" class="btn btn-outline">🏪 فتح المتجر</a>
      <a href="/reset?secret=${encodeURIComponent(RESET_SECRET)}" class="btn" onclick="return confirm('هل تريد توليد رمز QR جديد؟');">توليد QR جديد</a>
    </div>
  </div>
</body>
</html>`);
});

app.listen(PORT, () => {
  console.log(`🐰 بوابة متجر الأرنب للواتساب تعمل على المنفذ ${PORT}`);
  startWhatsApp();

  // Keep-alive: Render free instances sleep after ~15 min without inbound traffic,
  // which disconnects WhatsApp. Ping our own public URL every 10 minutes.
  if (SELF_URL) {
    console.log(`⏰ تفعيل الإبقاء على قيد التشغيل عبر ${SELF_URL}/health كل 10 دقائق`);
    setInterval(() => {
      fetch(`${SELF_URL}/health`, { signal: AbortSignal.timeout(15000) }).catch(
        (err) => console.warn('⚠️ keep-alive ping failed:', err.message)
      );
    }, 10 * 60 * 1000);
  }

  // Heartbeat: refresh the status shown in the store admin every 30 minutes
  setInterval(() => {
    if (connectionStatus === 'open') reportStatus('open', false);
  }, 30 * 60 * 1000);
});
