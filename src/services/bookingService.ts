import mongoose from "mongoose";
import Booking, { IBooking } from "../models/Booking.js";
import type { IHomestay } from "../models/Homestay.js";
import { ApiError } from "../utils/ApiError.js";
import { calcHours, calculatePriceWithRules, calcExtraGuestFee } from "../utils/pricingUtils.js";

// MongoDB matches both missing and explicit null status on legacy reservations.
export const OCCUPYING_STATUSES = ["pending", "confirmed", null];

export const isObjectId = (id: unknown): id is string =>
  typeof id === "string" && mongoose.isValidObjectId(id) && /^[a-f\d]{24}$/i.test(id);

/** Parse + validate dates and guest count coming from a request body. Throws ApiError(400). */
export const parseBookingInput = (
  checkIn: unknown,
  checkOut: unknown,
  guests: unknown,
  maxGuests: number,
): { checkInDate: Date; checkOutDate: Date; guestCount: number } => {
  const checkInDate = new Date(checkIn as string);
  const checkOutDate = new Date(checkOut as string);
  if (isNaN(checkInDate.getTime()) || isNaN(checkOutDate.getTime())) {
    throw ApiError.badRequest("Thời gian nhận/trả phòng không hợp lệ");
  }
  if (checkInDate >= checkOutDate) {
    throw ApiError.badRequest("Thời gian trả phòng phải sau nhận phòng");
  }
  const guestCount = Number(guests);
  if (!Number.isInteger(guestCount) || guestCount < 1) {
    throw ApiError.badRequest("Số khách phải là số nguyên ≥ 1");
  }
  if (guestCount > maxGuests) {
    throw ApiError.badRequest(`Homestay này chỉ chứa tối đa ${maxGuests} khách`);
  }
  return { checkInDate, checkOutDate, guestCount };
};

/** Price breakdown for a stay — single source of truth for every booking endpoint. */
export const computeBookingPrice = (
  homestay: Pick<IHomestay, "pricing" | "price">,
  checkIn: Date,
  checkOut: Date,
  guests: number,
): { hours: number; basePrice: number; extraGuestFee: number; autoPrice: number } => {
  const hours = calcHours(checkIn, checkOut);
  let basePrice: number;
  if (homestay.pricing && homestay.pricing.length > 0) {
    const result = calculatePriceWithRules(checkIn, hours, homestay.pricing, homestay.price);
    basePrice = result ? result.basePrice : homestay.price;
  } else {
    basePrice = (Math.ceil(hours / 24) || 1) * homestay.price;
  }
  const extraGuestFee = calcExtraGuestFee(guests);
  return { hours, basePrice, extraGuestFee, autoPrice: basePrice + extraGuestFee };
};

/** Validate an admin price override. Returns undefined when no override was sent. */
export const parsePriceOverride = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw ApiError.badRequest("Giá cuối không hợp lệ (phải ≥ 0)");
  return n;
};

const overlapQuery = (
  homestayId: unknown,
  checkIn: Date,
  checkOut: Date,
  excludeId?: unknown,
) => ({
  homestayId,
  status: { $in: OCCUPYING_STATUSES },
  checkIn: { $lt: checkOut },
  checkOut: { $gt: checkIn },
  ...(excludeId ? { _id: { $ne: excludeId } } : {}),
});

export const assertNoConflict = async (
  homestayId: unknown,
  checkIn: Date,
  checkOut: Date,
  excludeId?: unknown,
): Promise<void> => {
  if (await Booking.exists(overlapQuery(homestayId, checkIn, checkOut, excludeId))) {
    throw new ApiError(409, "Homestay đã được đặt trong khoảng thời gian này");
  }
};

/**
 * Insert a booking that must not overlap another occupying booking.
 * Check → insert → re-check: if two requests race, each sees the other on the
 * re-check and backs out, so a double booking is never kept (worst case both
 * fail and the user retries). Works without a replica set / transactions.
 */
export const createBookingWithoutOverlap = async (
  data: Record<string, unknown> & {
    homestayId: unknown;
    checkIn: Date;
    checkOut: Date;
    status?: string;
  },
): Promise<IBooking> => {
  const occupies = OCCUPYING_STATUSES.includes(data.status ?? "confirmed");
  if (occupies) await assertNoConflict(data.homestayId, data.checkIn, data.checkOut);

  const booking = await Booking.create(data);

  if (occupies) {
    const clash = await Booking.exists(
      overlapQuery(data.homestayId, data.checkIn, data.checkOut, booking._id),
    );
    if (clash) {
      await booking.deleteOne();
      throw new ApiError(409, "Homestay đã được đặt trong khoảng thời gian này");
    }
  }
  return booking;
};
