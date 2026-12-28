import nodemailer, { type SendMailOptions } from "nodemailer";
import { env } from "../config/env.js";
import { ApiError } from "./ApiError.js";

/**
 * Creates a nodemailer transporter using configuration from env.
 */
const createTransporter = (port: number, secure: boolean) => {
  return nodemailer.createTransport({
    host: env.EMAIL_HOST,
    port,
    secure,
    requireTLS: !secure,
    dnsTimeout: 3000,
    connectionTimeout: 6000,
    greetingTimeout: 4000,
    socketTimeout: 8000,
    auth: {
      user: env.EMAIL_USER,
      pass: env.EMAIL_PASS,
    },
  });
};

const mailError = (err: unknown) => {
  const { code, command, timeoutType, responseCode } = (err ?? {}) as {
    code?: string; command?: string; timeoutType?: string; responseCode?: number;
  };
  return { code, command, timeoutType, responseCode };
};

async function withSmtp(run: (transport: ReturnType<typeof createTransporter>) => Promise<unknown>) {
  const { EMAIL_HOST: host, EMAIL_PORT: port, EMAIL_SECURE: secure } = env;
  try {
    await run(createTransporter(port, secure));
  } catch (err) {
    // Only retry before a message could have been submitted. An idle socket
    // timeout after DATA leaves delivery uncertain and must never be retried.
    const info = mailError(err);
    if (host.toLowerCase() !== "smtp.gmail.com" || ![587, 465].includes(port) ||
        info.code !== "ETIMEDOUT" ||
        !["CONNECT_TIMEOUT", "GREETING_TIMEOUT"].includes(info.timeoutType ?? "")) {
      throw err;
    }
    const alternate = port === 587 ? 465 : 587;
    console.warn("[EMAIL SERVICE] Gmail connection timed out", { port, alternate });
    await run(createTransporter(alternate, alternate === 465));
  }
}

/** Deployment check. Never log an SMTP response, recipient, or credentials. */
export async function verifySmtp() {
  if (!env.EMAIL_USER || !env.EMAIL_PASS) return "NOT_CONFIGURED";
  try {
    await withSmtp((transport) => transport.verify());
    return "OK";
  } catch (err) {
    const { code, timeoutType } = mailError(err);
    const reason = timeoutType || code || "";
    return /^(CONNECT_TIMEOUT|GREETING_TIMEOUT|SOCKET_TIMEOUT|UPGRADE_TIMEOUT|EAUTH|ETLS|EDNS|ESOCKET|ECONNECTION|ETIMEDOUT)$/.test(reason)
      ? reason : "FAILED";
  }
}

const escapeHtml = (v: string): string =>
  v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export type OtpPurpose = "reset" | "verify";

const OTP_TEXT: Record<OtpPurpose, { intro: string; subject: string }> = {
  reset: {
    intro: "Chúng tôi nhận được yêu cầu lấy lại mật khẩu cho tài khoản",
    subject: "Mã xác thực lấy lại mật khẩu",
  },
  verify: {
    intro: "Cảm ơn bạn đã đăng ký tài khoản",
    subject: "Mã xác thực đăng ký tài khoản",
  },
};

/**
 * Sends an email containing a 6-digit OTP (password reset or registration verification).
 */
export const sendOtpEmail = async (
  email: string,
  otp: string,
  name: string,
  purpose: OtpPurpose,
): Promise<{ success: boolean; simulated?: boolean }> => {
  const isProd = env.NODE_ENV === "production";

  // If no SMTP configured, print OTP to console for seamless dev/testing (never in production logs)
  if (!env.EMAIL_USER || !env.EMAIL_PASS) {
    if (isProd) {
      throw new ApiError(503, "Dịch vụ email chưa được cấu hình");
    }
    console.log("=================================================");
    console.log(`[EMAIL SERVICE] 📧 ${purpose.toUpperCase()} OTP FOR ${email}`);
    console.log(`[EMAIL SERVICE] 🔑 OTP CODE: ${otp}`);
    console.log(`[EMAIL SERVICE] ⏳ EXPIRES IN: 15 minutes`);
    console.log("=================================================");
    return { success: true, simulated: true };
  }

  const html = `
    <!DOCTYPE html>
    <html lang="vi">
    <head>
      <meta charset="utf-8">
      <style>
        body { font-family: 'Segoe UI', Arial, sans-serif; background-color: #f8fafc; margin: 0; padding: 20px; color: #1e293b; }
        .container { max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
        .header { background: linear-gradient(135deg, #2563eb, #4f46e5); padding: 30px 20px; text-align: center; color: white; }
        .header h1 { margin: 0; font-size: 24px; font-weight: 800; }
        .header p { margin: 6px 0 0; font-size: 13px; opacity: 0.9; }
        .content { padding: 30px 24px; }
        .greeting { font-size: 16px; font-weight: 600; margin-bottom: 12px; }
        .message { font-size: 14px; line-height: 1.6; color: #475569; margin-bottom: 24px; }
        .otp-box { text-align: center; margin: 24px 0; background: #eff6ff; border: 2px dashed #3b82f6; border-radius: 12px; padding: 18px; }
        .otp-code { font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #1d4ed8; font-family: monospace; }
        .otp-note { font-size: 12px; color: #64748b; margin-top: 6px; }
        .warning { font-size: 12px; color: #ef4444; background: #fef2f2; border-left: 3px solid #ef4444; padding: 10px 12px; border-radius: 6px; margin-top: 20px; line-height: 1.5; }
        .footer { padding: 20px; text-align: center; font-size: 11px; color: #94a3b8; border-top: 1px solid #f1f5f9; background: #f8fafc; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>CathomeStay</h1>
          <p>Hệ thống Đặt phòng & Quản lý Homestay</p>
        </div>
        <div class="content">
          <div class="greeting">Xin chào ${escapeHtml(name || "bạn")},</div>
          <div class="message">
            ${OTP_TEXT[purpose].intro} <strong>${escapeHtml(email)}</strong> của bạn trên hệ thống CathomeStay.
            <br>Vui lòng sử dụng mã xác thực dưới đây để tiếp tục:
          </div>
          <div class="otp-box">
            <div class="otp-code">${otp}</div>
            <div class="otp-note">Mã xác thực có hiệu lực trong vòng 15 phút</div>
          </div>
          <div class="warning">
            ⚠️ <strong>Lưu ý bảo mật:</strong> Tuyệt đối không cung cấp mã này cho người khác. Nếu bạn không gửi yêu cầu này, vui lòng bỏ qua email hoặc liên hệ với chúng tôi để bảo vệ tài khoản.
          </div>
        </div>
        <div class="footer">
          © ${new Date().getFullYear()} HomeStay. Mọi thắc mắc vui lòng liên hệ hotline 1900 6868 hoặc gửi email về hotro@homestay.vn.
        </div>
      </div>
    </body>
    </html>
  `;

  try {
    const message: SendMailOptions = {
      from: env.EMAIL_FROM,
      to: email,
      subject: `[CathomeStay] ${OTP_TEXT[purpose].subject}: ${otp}`,
      html,
    };
    await withSmtp((transport) => transport.sendMail(message));
    return { success: true };
  } catch (err) {
    console.error("[EMAIL SERVICE] SMTP failure", mailError(err));
    if (isProd) throw new ApiError(503, "Không gửi được email, vui lòng thử lại sau");
    // Dev only: print OTP so the flow can be tested without SMTP
    console.log(`[EMAIL SERVICE FALLBACK] 🔑 OTP for ${email}: ${otp}`);
    return { success: true, simulated: true };
  }
};
