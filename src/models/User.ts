import mongoose, { Document, Schema } from "mongoose";
import bcrypt from "bcryptjs";

interface Otp {
  code: string;
  expires: Date;
  attempts: number;
}

const OtpSchema = new Schema<Otp>({
  code: { type: String, required: true },
  expires: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
}, { _id: false });

export interface IUser extends Document {
  name: string;
  email: string;
  password?: string;
  role: "user" | "admin";
  avatar?: string;
  phone?: string;
  googleId?: string;
  isEmailVerified: boolean;
  emailVerification?: Otp;
  passwordReset?: Otp;
  resetPasswordOtp?: string;
  resetPasswordExpires?: Date;
  resetPasswordAttempts?: number;
  createdAt: Date;
  comparePassword(candidatePassword: string): Promise<boolean>;
}

const UserSchema = new Schema<IUser>(
  {
    name: {
      type: String,
      required: [true, "Vui lòng nhập tên"],
      trim: true,
      maxlength: [100, "Tên không được quá 100 ký tự"],
    },
    email: {
      type: String,
      required: [true, "Vui lòng nhập email"],
      unique: true,
      lowercase: true,
      match: [/^\S+@\S+\.\S+$/, "Email không hợp lệ"],
    },
    password: {
      type: String,
      required: [
        function (this: IUser) {
          return !this.googleId;
        },
        "Vui lòng nhập mật khẩu",
      ],
      minlength: [6, "Mật khẩu phải có ít nhất 6 ký tự"],
      select: false,
    },
    role: {
      type: String,
      enum: ["user", "admin"],
      default: "user",
    },
    avatar: {
      type: String,
      default: "",
    },
    phone: {
      type: String,
      default: "",
    },
    googleId: {
      type: String,
      sparse: true,
    },
    // Default true so accounts created before email verification existed are not locked out;
    // register() explicitly sets false.
    isEmailVerified: {
      type: Boolean,
      default: true,
    },
    emailVerification: { type: OtpSchema, select: false },
    passwordReset: { type: OtpSchema, select: false },
    // Keep legacy OTP fields out of API responses until the next save removes them.
    resetPasswordOtp: { type: String, select: false },
    resetPasswordExpires: { type: Date, select: false },
    resetPasswordAttempts: { type: Number, select: false },
  },
  { timestamps: true, optimisticConcurrency: true }
);

// Hash password before saving
UserSchema.pre<IUser>("save", async function () {
  if (!this.isNew) {
    this.set({ resetPasswordOtp: undefined, resetPasswordExpires: undefined, resetPasswordAttempts: undefined });
  }
  if (!this.password || !this.isModified("password")) return;
  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
});

UserSchema.methods.comparePassword = async function (
  candidatePassword: string
): Promise<boolean> {
  if (!this.password) return false;
  return bcrypt.compare(candidatePassword, this.password);
};

export default mongoose.model<IUser>("User", UserSchema);
