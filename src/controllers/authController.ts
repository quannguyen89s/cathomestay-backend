import { Request, Response } from "express";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { OAuth2Client } from "google-auth-library";
import User, { IUser } from "../models/User.js";
import { AuthRequest } from "../middlewares/auth.js";
import { env } from "../config/env.js";
import { sendOtpEmail } from "../utils/emailService.js";
import { handleError } from "../utils/response.js";

const googleClient = new OAuth2Client();

const generateToken = (id: string, role: string): string => {
  return jwt.sign({ id, role }, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRE,
  } as jwt.SignOptions);
};

const OTP_TTL_MS = 15 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

/** Puts a fresh 6-digit OTP on the user (caller saves). */
const issueOtp = (user: IUser): string => {
  const otp = crypto.randomInt(100000, 1000000).toString();
  user.resetPasswordOtp = otp;
  user.resetPasswordExpires = new Date(Date.now() + OTP_TTL_MS);
  user.resetPasswordAttempts = 0;
  return otp;
};

const clearOtp = (user: IUser) => {
  user.resetPasswordOtp = undefined;
  user.resetPasswordExpires = undefined;
  user.resetPasswordAttempts = 0;
};

/**
 * Checks an OTP against the user (needs the +resetPassword* fields selected).
 * Returns an error message, or null when correct. Counts failed attempts and burns the code after 5.
 */
const checkOtp = async (user: IUser, otp: unknown): Promise<string | null> => {
  if (!user.resetPasswordExpires || user.resetPasswordExpires.getTime() < Date.now()) {
    return "Mã xác thực đã hết hạn (chỉ có hiệu lực trong 15 phút). Vui lòng yêu cầu mã mới.";
  }
  const attempts = user.resetPasswordAttempts || 0;
  if (attempts >= MAX_OTP_ATTEMPTS) {
    clearOtp(user);
    await user.save();
    return "Bạn đã nhập sai mã xác thực quá 5 lần. Mã đã bị hủy vì lý do an toàn, vui lòng yêu cầu mã mới.";
  }
  if (!user.resetPasswordOtp || user.resetPasswordOtp !== String(otp).trim()) {
    user.resetPasswordAttempts = attempts + 1;
    await user.save();
    const remaining = Math.max(0, MAX_OTP_ATTEMPTS - (attempts + 1));
    return `Mã xác thực không chính xác. Bạn còn ${remaining} lần thử.`;
  }
  return null;
};

const publicUser = (user: IUser) => ({
  _id: user._id,
  name: user.name,
  email: user.email,
  role: user.role,
  phone: user.phone || "",
  avatar: user.avatar || "",
});

const normalizeEmail = (email: unknown) => String(email).toLowerCase().trim();

/** Emails a verification OTP and answers with code EMAIL_NOT_VERIFIED so the client shows the OTP step. */
const sendVerificationRequired = async (res: Response, user: IUser, status = 403): Promise<void> => {
  const otp = issueOtp(user);
  await user.save();
  await sendOtpEmail(user.email, otp, user.name, "verify");
  res.status(status).json({
    success: status < 400, // register: 201 created; login: 403 blocked
    code: "EMAIL_NOT_VERIFIED",
    email: user.email,
    message: "Mã xác thực đã được gửi tới email của bạn. Vui lòng nhập mã để hoàn tất.",
  });
};

// @desc   Register user
// @route  POST /api/auth/register
export const register = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, email, password, phone } = req.body;

    if (!name || !email || !password) {
      res.status(400).json({ success: false, message: "Vui lòng điền đầy đủ thông tin" });
      return;
    }

    const normalizedEmail = normalizeEmail(email);
    const existing = await User.findOne({ email: normalizedEmail }).select("+password");
    if (existing?.isEmailVerified) {
      res.status(400).json({ success: false, message: "Email đã được sử dụng" });
      return;
    }

    // An unverified account is only a pending sign-up: restart it with the new details.
    // Verifying needs this password too, so whoever registered last can't use the owner's code.
    const user = existing ?? new User({ email: normalizedEmail, isEmailVerified: false });
    user.name = name;
    user.password = password;
    user.phone = phone;

    // 201: account created, but no token until the email is verified
    await sendVerificationRequired(res, user, 201);
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Login user
// @route  POST /api/auth/login
export const login = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      res.status(400).json({ success: false, message: "Vui lòng nhập email và mật khẩu" });
      return;
    }

    const user = await User.findOne({ email: normalizeEmail(email) }).select("+password");
    if (!user) {
      res.status(401).json({ success: false, message: "Email hoặc mật khẩu không đúng" });
      return;
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      res.status(401).json({ success: false, message: "Email hoặc mật khẩu không đúng" });
      return;
    }

    // Also acts as "resend code" for the OTP step: each call emails a fresh code
    if (!user.isEmailVerified) {
      await sendVerificationRequired(res, user);
      return;
    }

    const token = generateToken(user._id.toString(), user.role);

    res.json({
      success: true,
      message: "Đăng nhập thành công",
      token,
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        phone: user.phone,
        avatar: user.avatar,
      },
    });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Login / Register with Google
// @route  POST /api/auth/google
export const googleLogin = async (req: Request, res: Response): Promise<void> => {
  try {
    const { credential } = req.body;

    if (!credential) {
      res.status(400).json({ success: false, message: "Thiếu mã xác thực từ Google" });
      return;
    }

    if (!env.GOOGLE_CLIENT_ID) {
      res.status(500).json({ success: false, message: "Đăng nhập Google chưa được cấu hình" });
      return;
    }

    // Only trust tokens issued for OUR client ID — a token minted for another app
    // must never log anyone in here.
    let payload;
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken: credential,
        audience: env.GOOGLE_CLIENT_ID,
      });
      payload = ticket.getPayload();
    } catch {
      payload = undefined;
    }

    if (!payload?.email || payload.email_verified !== true) {
      res.status(401).json({
        success: false,
        message: "Xác thực tài khoản Google không hợp lệ hoặc đã hết hạn",
      });
      return;
    }

    const email = payload.email.toLowerCase();
    const name = payload.name || email.split("@")[0];
    const picture = payload.picture || "";
    const googleId = payload.sub;

    // Find existing user by email
    let user = await User.findOne({ email });

    if (user) {
      let changed = false;
      if (!user.googleId) {
        user.googleId = googleId;
        changed = true;
      }
      if (!user.isEmailVerified) {
        // Google proved ownership. Drop the password from the unverified sign-up,
        // otherwise whoever made it could still log in with it.
        user.isEmailVerified = true;
        user.password = undefined;
        changed = true;
      }
      if (!user.avatar && picture) {
        user.avatar = picture;
        changed = true;
      }
      if (changed) {
        await user.save();
      }
    } else {
      // Create new user
      user = await User.create({
        name,
        email,
        googleId,
        avatar: picture,
        role: "user",
      });
    }

    const token = generateToken(user._id.toString(), user.role);

    res.json({
      success: true,
      message: "Đăng nhập Google thành công",
      token,
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        phone: user.phone || "",
        avatar: user.avatar || "",
      },
    });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get current user profile
// @route  GET /api/auth/me
export const getMe = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const user = await User.findById(req.user?._id);
    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }
    res.json({ success: true, user });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Update user profile
// @route  PUT /api/auth/profile
export const updateProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name, phone } = req.body;
    const user = await User.findByIdAndUpdate(
      req.user?._id,
      { name, phone },
      { new: true, runValidators: true }
    );
    res.json({ success: true, message: "Cập nhật thành công", user });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Change user password
// @route  PUT /api/auth/change-password
export const changePassword = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!newPassword || newPassword.length < 6) {
      res.status(400).json({
        success: false,
        message: "Mật khẩu mới phải có ít nhất 6 ký tự",
      });
      return;
    }

    const user = await User.findById(req.user?._id).select("+password");
    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }

    // If user already has a password set (normal accounts)
    if (user.password) {
      if (!currentPassword) {
        res.status(400).json({
          success: false,
          message: "Vui lòng nhập mật khẩu hiện tại",
        });
        return;
      }
      const isMatch = await user.comparePassword(currentPassword);
      if (!isMatch) {
        res.status(400).json({
          success: false,
          message: "Mật khẩu hiện tại không chính xác",
        });
        return;
      }
    }

    user.password = newPassword;
    await user.save();

    res.json({
      success: true,
      message: "Đổi mật khẩu thành công!",
    });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Request password reset OTP via email
// @route  POST /api/auth/forgot-password
export const forgotPassword = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email } = req.body;

    if (!email) {
      res.status(400).json({ success: false, message: "Vui lòng nhập địa chỉ email" });
      return;
    }

    const genericMessage =
      "Nếu email tồn tại trong hệ thống, mã xác thực đã được gửi. Vui lòng kiểm tra hộp thư (kể cả hòm thư Spam/Rác).";

    const user = await User.findOne({ email: String(email).toLowerCase().trim() });
    if (!user) {
      // Same answer as success so the endpoint can't be used to discover registered emails
      res.json({ success: true, message: genericMessage });
      return;
    }

    const otp = issueOtp(user);
    await user.save();
    await sendOtpEmail(user.email, otp, user.name, "reset");

    res.json({ success: true, message: genericMessage });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Reset password using OTP
// @route  POST /api/auth/reset-password
export const resetPassword = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, otp, newPassword } = req.body;

    if (!email || !otp || !newPassword) {
      res.status(400).json({
        success: false,
        message: "Vui lòng điền đầy đủ email, mã xác thực và mật khẩu mới",
      });
      return;
    }

    if (newPassword.length < 6) {
      res.status(400).json({
        success: false,
        message: "Mật khẩu mới phải có ít nhất 6 ký tự",
      });
      return;
    }

    const user = await User.findOne({ email: String(email).toLowerCase().trim() }).select(
      "+password +resetPasswordOtp +resetPasswordExpires +resetPasswordAttempts"
    );

    if (!user) {
      res.status(400).json({ success: false, message: "Mã xác thực không hợp lệ hoặc đã hết hạn" });
      return;
    }

    const otpError = await checkOtp(user, otp);
    if (otpError) {
      res.status(400).json({ success: false, message: otpError });
      return;
    }

    // Set new password (pre-save hook will hash it)
    user.password = newPassword;
    user.isEmailVerified = true; // the OTP proved they own the mailbox
    clearOtp(user);
    await user.save();

    res.json({
      success: true,
      message: "Đặt lại mật khẩu thành công! Bây giờ bạn có thể đăng nhập bằng mật khẩu mới.",
    });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Verify email with the OTP sent at registration/login, then log in
// @route  POST /api/auth/verify-email
export const verifyEmail = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password, otp } = req.body;
    if (!email || !password || !otp) {
      res.status(400).json({ success: false, message: "Vui lòng nhập mã xác thực" });
      return;
    }

    const user = await User.findOne({ email: normalizeEmail(email) }).select(
      "+password +resetPasswordOtp +resetPasswordExpires +resetPasswordAttempts"
    );
    // The password must match the pending sign-up (see register)
    if (!user || user.isEmailVerified || !(await user.comparePassword(String(password)))) {
      res.status(400).json({ success: false, message: "Mã xác thực không hợp lệ hoặc đã hết hạn" });
      return;
    }

    const otpError = await checkOtp(user, otp);
    if (otpError) {
      res.status(400).json({ success: false, message: otpError });
      return;
    }

    user.isEmailVerified = true;
    clearOtp(user);
    await user.save();

    res.json({
      success: true,
      message: "Xác thực email thành công",
      token: generateToken(user._id.toString(), user.role),
      user: publicUser(user),
    });
  } catch (error: unknown) {
    handleError(res, error);
  }
};
