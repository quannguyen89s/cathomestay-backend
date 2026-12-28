import type { Response } from "express";
import mongoose from "mongoose";
import multer from "multer";
import { ApiError } from "./ApiError.js";
import { env } from "../config/env.js";

/** Send an error JSON response. */
export const sendError = (
  res: Response,
  message: string,
  statusCode = 500,
): void => {
  res.status(statusCode).json({ success: false, message });
};

/**
 * Single place that turns any thrown error into an HTTP response.
 * Known client errors keep their message; unexpected errors are logged and
 * hidden behind a generic message in production so internals never leak.
 */
export const handleError = (res: Response, error: unknown): void => {
  if (error instanceof ApiError) {
    sendError(res, error.message, error.statusCode);
    return;
  }
  if (error instanceof mongoose.Error.VersionError) {
    sendError(res, "Thông tin đã thay đổi. Vui lòng thử lại với thông tin mới nhất.", 409);
    return;
  }
  if (error instanceof mongoose.Error.ValidationError) {
    sendError(res, Object.values(error.errors).map((e) => e.message).join(", "), 400);
    return;
  }
  if (error instanceof mongoose.Error.CastError) {
    sendError(res, "Dữ liệu không hợp lệ", 400);
    return;
  }
  if (error instanceof multer.MulterError) {
    const msg = error.code === "LIMIT_FILE_SIZE" ? "Ảnh vượt quá 5MB" : error.message;
    sendError(res, msg, 400);
    return;
  }
  if (error instanceof SyntaxError) {
    sendError(res, "Dữ liệu JSON không hợp lệ", 400);
    return;
  }
  if ((error as { code?: number })?.code === 11000) {
    sendError(res, "Dữ liệu đã tồn tại", 409);
    return;
  }

  console.error("[ERROR]", error);
  const detail = error instanceof Error ? error.message : "";
  sendError(res, env.NODE_ENV === "production" || !detail ? "Lỗi server" : detail, 500);
};
