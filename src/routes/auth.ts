import { Router } from "express";
import {
  register,
  login,
  googleLogin,
  forgotPassword,
  resetPassword,
  verifyEmail,
  getMe,
  updateProfile,
  changePassword,
} from "../controllers/authController.js";
import { protect } from "../middlewares/auth.js";
import { authLimiter, createOtpLimiter } from "../middlewares/rateLimiter.js";

const router = Router();

router.post("/register", authLimiter, register);
router.post("/login", authLimiter, login);
router.post("/google", authLimiter, googleLogin);
router.post("/forgot-password", createOtpLimiter(), forgotPassword);
router.post("/reset-password", createOtpLimiter(10), resetPassword);
router.post("/verify-email", createOtpLimiter(15), verifyEmail);
router.get("/me", protect, getMe);
router.put("/profile", protect, updateProfile);
router.put("/change-password", protect, changePassword);

export default router;
