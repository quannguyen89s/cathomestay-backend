import { env } from "../config/env.js";
import { ApiError } from "./ApiError.js";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DELIVERY_TIMEOUT_MS = 10_000;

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
): Promise<void> => {
  if (!env.RESEND_API_KEY) {
    if (env.NODE_ENV === "development" && env.OTP_PREVIEW) {
      console.log(`[Local OTP] ${purpose}: ${otp}`);
      return;
    }
    throw new ApiError(503, "Dịch vụ email chưa được cấu hình");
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
          © ${new Date().getFullYear()} CathomeStay · cathomestay.studio
        </div>
      </div>
    </body>
    </html>
  `;

  const subject = `[CathomeStay] ${OTP_TEXT[purpose].subject}`;
  const text = `${subject}: ${otp}. Mã có hiệu lực trong 15 phút. Không chia sẻ mã với bất kỳ ai.`;
  let status: number | undefined;
  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
        "User-Agent": "CathomeStay/1.0",
      },
      body: JSON.stringify({ from: env.RESEND_FROM, to: [email], subject, html, text }),
    });
    status = response.status;
    const result = await response.json() as { id?: unknown } | null;
    if (response.ok && typeof result?.id === "string" && result.id.trim()) return;
  } catch (error) {
    // Resend may have accepted a timed-out request. Do not resubmit it automatically.
    if (error instanceof Error && error.name === "TimeoutError") {
      console.error("[Resend] Delivery request timed out");
      throw new ApiError(503, "Dịch vụ email phản hồi chậm. Vui lòng thử lại sau.");
    }
  }

  // Provider errors may include the address or message contents.
  console.error("[Resend] Delivery failed", status ?? "network error");
  throw new ApiError(503, "Không gửi được email, vui lòng thử lại sau");
};
