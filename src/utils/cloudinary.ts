import { v2 as cloudinary } from "cloudinary";
import { env } from "../config/env.js";

const folder = env.STAGING ? "homestay-staging" : "homestay";

cloudinary.config({
  cloud_name: env.CLOUDINARY_CLOUD_NAME,
  api_key: env.CLOUDINARY_API_KEY,
  api_secret: env.CLOUDINARY_API_SECRET,
});

export const uploadImage = async (filePath: string): Promise<string> => {
  const result = await cloudinary.uploader.upload(filePath, {
    folder,
    transformation: [{ width: 1200, height: 800, crop: "fill", quality: "auto" }],
  });
  return result.secure_url;
};

export const deleteImage = async (publicId: string): Promise<void> => {
  if (env.STAGING && !/^homestay-staging\/[a-zA-Z0-9_-]+$/.test(publicId)) {
    throw new Error("Refusing to delete an image outside staging");
  }
  await cloudinary.uploader.destroy(publicId);
};

export const getPublicIdFromUrl = (url: string): string => {
  const parts = url.split("/");
  const filename = parts[parts.length - 1];
  const folder = parts[parts.length - 2];
  return `${folder}/${filename.split(".")[0]}`;
};

export default cloudinary;
