import nodemailer from 'nodemailer';

export function makeVerificationMailer({ smtpUrl, publicUrl, from }) {
  if (!smtpUrl) return undefined;
  const smtp = new URL(smtpUrl);
  if (!['smtp:', 'smtps:'].includes(smtp.protocol)) throw new Error('SMTP_URL must use smtp or smtps');
  const site = new URL(publicUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname);
  if ((site.protocol !== 'https:' && !(local && site.protocol === 'http:')) ||
      site.username || site.password || site.pathname !== '/' || site.search || site.hash) {
    throw new Error('PUBLIC_URL must be the Halves HTTPS origin');
  }
  const sender = from ?? `no-reply@${site.hostname}`;
  if (!/^[^@\s<>]+@[^@\s<>]+$/.test(sender) || sender.split('@')[1].toLowerCase() !== site.hostname) {
    throw new Error('MAIL_FROM must use the Halves domain in PUBLIC_URL');
  }
  const transport = nodemailer.createTransport({
    host: smtp.hostname,
    port: smtp.port ? Number(smtp.port) : undefined,
    secure: smtp.protocol === 'smtps:',
    requireTLS: smtp.protocol === 'smtp:',
    auth: smtp.username ? { user: decodeURIComponent(smtp.username), pass: decodeURIComponent(smtp.password) } : undefined,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
  });

  return {
    async send({ to, language, token, lifetimeHours, purpose }) {
      const link = new URL(site);
      const reset = purpose === 'reset';
      link.hash = (reset ? 'reset-password=' : 'verify-email=') + token;
      const persian = language === 'fa';
      const subject = reset
        ? (persian ? 'بازنشانی رمز عبور Halves' : 'Reset your Halves password')
        : (persian ? 'تأیید ایمیل در Halves' : 'Verify your Halves email');
      const instruction = reset
        ? (persian ? 'برای انتخاب رمز عبور جدید، این پیوند را باز کنید.' : 'Open this link to set a new password.')
        : (persian
          ? 'برای تأیید ایمیل، این پیوند را باز کنید و رمز عبور Halves را وارد کنید.'
          : 'Open this link and enter your Halves password to verify your email.');
      const note = persian
        ? `پیوند تا ${lifetimeHours} ساعت معتبر است. اگر این درخواست را نداده‌اید، پیام را نادیده بگیرید.`
        : `The link expires in ${lifetimeHours} hours. If you did not request it, you can ignore this email.`;
      const text = `${instruction}\n\n${link}\n\n${note}`;
      await transport.sendMail({ from: { name: 'Halves', address: sender }, to, subject, text });
    },
  };
}
