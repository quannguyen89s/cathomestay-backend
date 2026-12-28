import { Response } from "express";
import mongoose from "mongoose";
import User from "../models/User.js";
import Homestay from "../models/Homestay.js";
import Booking from "../models/Booking.js";
import { AuthRequest } from "../middlewares/auth.js";
import { createNotificationHelper } from "./notificationController.js";
import {
  OCCUPYING_STATUSES,
  isObjectId,
  parseBookingInput,
  computeBookingPrice,
  parsePriceOverride,
  assertNoConflict,
  createBookingWithoutOverlap,
} from "../services/bookingService.js";
import { escapeRegex } from "../utils/escapeRegex.js";
import { generateBookingExcel } from "../utils/excelExport.js";
import {
  buildBookingDbQuery,
  filterBookingRows,
  sortBookingRows,
  paginateRows,
  needsInMemoryFilter,
  dbSort,
  parsePaging,
  type BookingQueryOptions,
} from "../services/bookingFilterService.js";
import { handleError } from "../utils/response.js";

/**
 * @types/express v5 widens req.params values to `string | string[]`.
 * This helper always returns a plain `string` so typed helpers like
 * buildBookingDbQuery (which expect `string`) remain type-safe.
 */
const VALID_STATUSES = ["pending", "confirmed", "cancelled", "completed"];

const paramId = (p: string | string[] | undefined): string =>
  Array.isArray(p) ? (p[0] ?? "") : (p ?? "");

// @desc   Get dashboard stats
// @route  GET /api/admin/stats
export const getStats = async (
  _req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const [totalUsers, totalHomestays, totalBookings, bookingStats] =
      await Promise.all([
        User.countDocuments({ role: "user" }),
        Homestay.countDocuments(),
        Booking.countDocuments(),
        Booking.aggregate([
          {
            $group: {
              _id: { $ifNull: ["$status", "confirmed"] },
              count: { $sum: 1 },
              revenue: { $sum: { $ifNull: ["$finalPrice", "$totalPrice"] } },
            },
          },
        ]),
      ]);

    const stats: Record<string, number> = {
      totalUsers,
      totalHomestays,
      totalBookings,
      totalRevenue: 0,
    };

    bookingStats.forEach((s) => {
      if (s._id === "confirmed" || s._id === "completed") {
        stats.totalRevenue += s.revenue;
      }
    });

    res.json({ success: true, stats, bookingStats });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get all users
// @route  GET /api/admin/users
export const getAllUsers = async (
  _req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const users = await User.find().sort({ createdAt: -1 });
    res.json({ success: true, users });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Update user role
// @route  PUT /api/admin/users/:id/role
export const updateUserRole = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const { role } = req.body;
    if (!["user", "admin"].includes(role)) {
      res.status(400).json({ success: false, message: "Role không hợp lệ" });
      return;
    }

    if (req.params.id === req.user?._id.toString() && role !== "admin") {
      res.status(400).json({ success: false, message: "Không thể tự hạ quyền admin của chính mình" });
      return;
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { role },
      { new: true },
    );

    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }

    res.json({ success: true, message: "Cập nhật quyền thành công", user });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Delete user
// @route  DELETE /api/admin/users/:id
export const deleteUser = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    if (req.params.id === req.user?._id.toString()) {
      res.status(400).json({ success: false, message: "Không thể tự xóa tài khoản của chính mình" });
      return;
    }
    const user = await User.findByIdAndDelete(req.params.id);
    if (!user) {
      res.status(404).json({ success: false, message: "Không tìm thấy người dùng" });
      return;
    }
    res.json({ success: true, message: "Xóa người dùng thành công" });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get all bookings (admin) with pagination, status filter, and search
// @route  GET /api/admin/bookings
export const getAllBookings = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const {
      page   = "1",
      limit  = "8",
      status,
      search,
    } = req.query as Record<string, string | undefined>;

    const pageNum  = Math.max(1, parseInt(page)  || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 8));
    const skip     = (pageNum - 1) * limitNum;

    const filter: Record<string, unknown> = {};

    if (status && status !== "all") {
      if (!VALID_STATUSES.includes(status)) {
        res.status(400).json({ success: false, message: "Trạng thái không hợp lệ" });
        return;
      }
      filter.status = status === "confirmed" ? { $in: ["confirmed", null] } : status;
    }

    if (search?.trim()) {
      const regex = new RegExp(escapeRegex(search.trim().slice(0, 100)), "i");
      const [matchingHomestays, matchingUsers] = await Promise.all([
        Homestay.find({ title: regex }).select("_id").lean(),
        User.find({ $or: [{ name: regex }, { email: regex }] }).select("_id").lean(),
      ]);
      const homestayIds = matchingHomestays.map((h) => h._id);
      const userIds     = matchingUsers.map((u) => u._id);
      filter.$or = [
        { "customerInfo.name":  regex },
        { "customerInfo.phone": regex },
        { "customerInfo.email": regex },
        ...(homestayIds.length ? [{ homestayId: { $in: homestayIds } }] : []),
        ...(userIds.length     ? [{ userId:     { $in: userIds     } }] : []),
      ];
    }

    const [bookings, total] = await Promise.all([
      Booking.find(filter)
        .populate("userId",    "name email phone")
        .populate("homestayId", "title location city images price")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum),
      Booking.countDocuments(filter),
    ]);

    res.json({
      success: true,
      bookings,
      pagination: {
        page:  pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

async function notifyStatusChange(booking: {
  _id: unknown;
  userId: { _id: mongoose.Types.ObjectId } | null;
  homestayId: { title?: string } | null;
  status: string;
}, previousStatus: string) {
  const { status } = booking;
  if (status === (previousStatus ?? "confirmed")) return;
  // Trigger notification if linked to a user
  const targetUserId = booking.userId?._id;
  if (targetUserId) {
    const homestayTitle = booking.homestayId?.title || "homestay";
    if (status === "confirmed") {
      await createNotificationHelper({
        userId: targetUserId,
        title: "Đơn đặt phòng đã được xác nhận!",
        message: `Đơn đặt phòng của bạn tại "${homestayTitle}" đã được Quản trị viên duyệt xác nhận.`,
        type: "booking_confirmed",
        link: "/dashboard",
        metadata: { bookingId: booking._id },
      });
    } else if (status === "cancelled") {
      await createNotificationHelper({
        userId: targetUserId,
        title: "Đơn đặt phòng đã bị hủy",
        message: `Đơn đặt phòng của bạn tại "${homestayTitle}" đã bị hủy bởi Quản trị viên.`,
        type: "booking_cancelled",
        link: "/dashboard",
        metadata: { bookingId: booking._id },
      });
    } else if (status === "completed") {
      await createNotificationHelper({
        userId: targetUserId,
        title: "Kỳ nghỉ hoàn thành",
        message: `Kỳ nghỉ tại "${homestayTitle}" đã hoàn thành. Cảm ơn bạn đã đồng hành cùng Cathomestay!`,
        type: "booking_completed",
        link: "/dashboard",
        metadata: { bookingId: booking._id },
      });
    }
  }
}

// @desc   Update booking status (admin)
// @route  PUT /api/admin/bookings/:id/status
export const updateBookingStatus = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const { status } = req.body;
    if (!VALID_STATUSES.includes(status)) {
      res.status(400).json({ success: false, message: "Trạng thái không hợp lệ" });
      return;
    }

    const current = await Booking.findById(req.params.id).select("homestayId checkIn checkOut status");
    if (!current) {
      res.status(404).json({ success: false, message: "Không tìm thấy đặt phòng" });
      return;
    }
    if (OCCUPYING_STATUSES.includes(status)) {
      await assertNoConflict(current.homestayId, current.checkIn, current.checkOut, current._id);
    }

    const booking = await Booking.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true },
    )
      .populate<{ userId: { _id: mongoose.Types.ObjectId } | null }>("userId", "name email phone")
      .populate<{ homestayId: { title?: string } | null }>("homestayId", "title location city images price");

    if (!booking) {
      res.status(404).json({ success: false, message: "Không tìm thấy đặt phòng" });
      return;
    }

    await notifyStatusChange(booking, current.status);

    res.json({ success: true, message: "Cập nhật trạng thái thành công", booking });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get a single booking by ID (admin)
// @route  GET /api/admin/bookings/:id
export const getBookingById = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const id = paramId(req.params.id);
    if (!id || !/^[a-f\d]{24}$/i.test(id)) {
      res.status(400).json({ success: false, message: "ID đặt phòng không hợp lệ" });
      return;
    }
    const booking = await Booking.findById(id)
      .populate("userId", "name email phone")
      .populate("homestayId", "title location city images price pricing maxGuests")
      .populate("createdBy", "name email");
    if (!booking) {
      res.status(404).json({ success: false, message: "Không tìm thấy đặt phòng" });
      return;
    }
    res.json({ success: true, booking });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Update a booking (admin only)
// @route  PUT /api/admin/bookings/:id
export const updateBooking = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const id = paramId(req.params.id);
    if (!id || !/^[a-f\d]{24}$/i.test(id)) {
      res.status(400).json({ success: false, message: "ID đặt phòng không hợp lệ" });
      return;
    }

    const booking = await Booking.findById(id);
    if (!booking) {
      res.status(404).json({ success: false, message: "Không tìm thấy đặt phòng" });
      return;
    }

    const {
      checkIn,
      checkOut,
      guests,
      note,
      adminNote,
      status,
      finalPrice: overridePrice,
      customerInfo,
    } = req.body as {
      checkIn?: string;
      checkOut?: string;
      guests?: number;
      note?: string;
      adminNote?: string;
      status?: string;
      finalPrice?: number | string;
      /**
       * Booking-snapshot customer info. Editing this NEVER touches the
       * linked User account — it only updates the per-booking fields
       * (booking.customerInfo.{name,phone,email}). For walk-in bookings
       * (no userId) this is the only source of customer info.
       */
      customerInfo?: { name?: string; phone?: string; email?: string };
    };

    if (status && !VALID_STATUSES.includes(status)) {
      res.status(400).json({ success: false, message: "Trạng thái không hợp lệ" });
      return;
    }

    const homestay = await Homestay.findById(booking.homestayId).select("pricing price maxGuests");

    // Resolve effective dates and guest count (fall back to stored values)
    const { checkInDate, checkOutDate, guestCount } = parseBookingInput(
      checkIn ?? booking.checkIn,
      checkOut ?? booking.checkOut,
      guests ?? booking.guests,
      homestay?.maxGuests ?? Number.MAX_SAFE_INTEGER,
    );
    const fp = parsePriceOverride(overridePrice);

    // Moving dates, or re-activating a cancelled booking, must not overlap another booking
    const effectiveStatus = status ?? booking.status;
    if (
      (checkIn || checkOut || status) &&
      OCCUPYING_STATUSES.includes(effectiveStatus)
    ) {
      await assertNoConflict(booking.homestayId, checkInDate, checkOutDate, booking._id);
    }

    // Build the update patch
    const patch: Record<string, unknown> = {};
    if (checkIn)              patch.checkIn   = checkInDate;
    if (checkOut)             patch.checkOut  = checkOutDate;
    if (guests != null)       patch.guests    = guestCount;
    if (note      !== undefined) patch.note      = note;
    if (adminNote !== undefined) patch.adminNote = adminNote;
    if (status)               patch.status    = status;

    // Customer-info snapshot: dot-notation paths so only sent keys are written
    // and the linked User account is never modified.
    if (customerInfo && typeof customerInfo === "object") {
      if (typeof customerInfo.name === "string") {
        patch["customerInfo.name"] = customerInfo.name.trim();
      }
      if (typeof customerInfo.phone === "string") {
        patch["customerInfo.phone"] = customerInfo.phone.trim();
      }
      if (typeof customerInfo.email === "string") {
        patch["customerInfo.email"] = customerInfo.email.trim();
      }
    }

    // Preserve the agreed price and historical breakdown on non-pricing edits.
    const stayChanged = +checkInDate !== +booking.checkIn ||
      +checkOutDate !== +booking.checkOut || guestCount !== booking.guests;
    if (stayChanged && homestay) {
      const { hours, extraGuestFee, basePrice, autoPrice } = computeBookingPrice(
        homestay, checkInDate, checkOutDate, guestCount,
      );
      patch.hours = hours;
      patch.originalPrice = basePrice;
      patch.extraGuestFee = extraGuestFee;
      patch.finalPrice = patch.totalPrice = fp ?? autoPrice;
    } else if (fp !== undefined) {
      patch.finalPrice = patch.totalPrice = fp;
    }

    const updated = await Booking.findByIdAndUpdate(
      id,
      { $set: patch },
      { new: true },
    )
      .populate<{ userId: { _id: mongoose.Types.ObjectId } | null }>("userId", "name email phone")
      .populate<{ homestayId: { title?: string } | null }>("homestayId", "title location city images price pricing maxGuests")
      .populate("createdBy", "name email");

    if (!updated) {
      res.status(404).json({ success: false, message: "Không tìm thấy đặt phòng" });
      return;
    }
    if (status) await notifyStatusChange(updated, booking.status);
    res.json({ success: true, message: "Cập nhật đặt phòng thành công", booking: updated });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Delete a booking (admin only)
// @route  DELETE /api/admin/bookings/:id
export const deleteBooking = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const id = paramId(req.params.id);

    // Validate ObjectId format before hitting the database so Mongoose never
    // throws a CastError (which would produce a confusing 500 response).
    if (!id || !/^[a-f\d]{24}$/i.test(id)) {
      res.status(400).json({ success: false, message: "ID đặt phòng không hợp lệ" });
      return;
    }

    // findByIdAndDelete only needs the _id — no ownership or createdBy check.
    // Admins can delete any booking regardless of who created it or whether the
    // booking has a userId / customerInfo / createdBy field.
    const booking = await Booking.findByIdAndDelete(id);

    if (!booking) {
      res.status(404).json({ success: false, message: "Không tìm thấy đặt phòng (có thể đã bị xóa trước đó)" });
      return;
    }

    res.json({ success: true, message: "Xóa đặt phòng thành công" });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get all homestays (admin - includes unavailable)
// @route  GET /api/admin/homestays
export const getAllHomestays = async (
  _req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const homestays = await Homestay.find()
      .populate("createdBy", "name email")
      .sort({ createdAt: -1 });
    res.json({ success: true, homestays });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Admin creates a booking manually
// @route  POST /api/admin/bookings
export const createAdminBooking = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const {
      homestayId,
      userId,
      checkIn,
      checkOut,
      guests,
      note,
      adminNote,
      finalPrice: overridePrice,
      status = "confirmed",
      customerInfo,
    } = req.body;

    if (!homestayId || !checkIn || !checkOut || !guests) {
      res.status(400).json({ success: false, message: "Thiếu thông tin bắt buộc" });
      return;
    }
    if (userId && !isObjectId(userId)) {
      res.status(400).json({ success: false, message: "ID người dùng không hợp lệ" });
      return;
    }
    if (!isObjectId(homestayId)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }
    if (!["pending", "confirmed", "cancelled"].includes(status)) {
      res.status(400).json({ success: false, message: "Trạng thái không hợp lệ" });
      return;
    }
    if (!userId) {
      const guestName = customerInfo?.name?.trim();
      const guestPhone = customerInfo?.phone?.trim();
      if (!guestName || !guestPhone) {
        res.status(400).json({
          success: false,
          message: "Khi không chọn user có sẵn, cần nhập tên và số điện thoại khách",
        });
        return;
      }
    }

    const homestay = await Homestay.findById(homestayId);
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    const { checkInDate, checkOutDate, guestCount } = parseBookingInput(
      checkIn,
      checkOut,
      guests,
      homestay.maxGuests,
    );
    const fp = parsePriceOverride(overridePrice);

    const { hours, basePrice, extraGuestFee, autoPrice } = computeBookingPrice(
      homestay,
      checkInDate,
      checkOutDate,
      guestCount,
    );
    // Admin may override the final price
    const finalPrice = fp ?? autoPrice;

    const booking = await createBookingWithoutOverlap({
      // Fallback to admin's own id when booking for a walk-in guest
      userId: userId || req.user?._id,
      homestayId,
      checkIn: checkInDate,
      checkOut: checkOutDate,
      hours,
      guests: guestCount,
      originalPrice: basePrice,
      extraGuestFee,
      finalPrice,
      totalPrice: finalPrice,
      status,
      note: note || "",
      adminNote: adminNote || "",
      createdBy: req.user?._id,
      customerInfo: customerInfo || {},
    });

    const populated = await booking.populate([
      { path: "homestayId", select: "title location images price pricing city" },
      { path: "userId", select: "name email phone" },
      { path: "createdBy", select: "name email" },
    ]);

    res.status(201).json({ success: true, message: "Tạo đặt phòng thành công", booking: populated });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get booking management list by homestay (admin)
// @route  GET /api/admin/homestays/:id/bookings
export const getHomestayBookings = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const opts = req.query as BookingQueryOptions;

    const homestayId = paramId(req.params.id);
    if (!isObjectId(homestayId)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }
    const homestay = await Homestay.findById(homestayId).select("_id pricing");
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    const dbQuery = buildBookingDbQuery(homestayId, opts);

    // Fast path: no in-memory-only filters → sort + paginate in MongoDB
    if (!needsInMemoryFilter(opts)) {
      const { pageNum, limitNum } = parsePaging(opts.page, opts.limit);
      const [bookings, [summary]] = await Promise.all([
        Booking.find(dbQuery)
          .populate("userId", "name phone email role")
          .populate("createdBy", "name email role")
          .sort(dbSort(opts.sortBy, opts.order))
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum),
        // Aggregation does not cast string IDs like find() does.
        Booking.aggregate<{ total: number; totalRevenue: number }>([
          { $match: { ...dbQuery, homestayId: new mongoose.Types.ObjectId(homestayId) } },
          { $group: {
            _id: null,
            total: { $sum: 1 },
            totalRevenue: { $sum: { $cond: [
              { $in: [{ $ifNull: ["$status", "confirmed"] }, ["confirmed", "completed"]] },
              { $ifNull: ["$finalPrice", "$totalPrice"] },
              0,
            ] } },
          } },
        ]),
      ]);
      const { total = 0, totalRevenue = 0 } = summary ?? {};
      res.json({
        success: true,
        bookings,
        totalRevenue,
        pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
      });
      return;
    }

    // shortcut: name/phone/combo filters load every booking of this homestay into memory;
    // move them into an aggregation ($lookup users) if a single homestay reaches tens of thousands of bookings.
    const docs = await Booking.find(dbQuery)
      .populate("userId", "name phone email role")
      .populate("createdBy", "name email role")
      .sort({ createdAt: -1 });

    const filtered = filterBookingRows(
      docs as Parameters<typeof filterBookingRows>[0],
      opts,
      homestay.pricing || [],
    );
    const sorted = sortBookingRows(
      filtered as Parameters<typeof sortBookingRows>[0],
      opts.sortBy,
      opts.order,
    );
    const { paged, total, pageNum, limitNum } = paginateRows(
      sorted,
      opts.page,
      opts.limit,
    );

    res.json({
      success: true,
      bookings: paged,
      totalRevenue: filtered.reduce((sum, b) =>
        !b.status || b.status === "confirmed" || b.status === "completed"
          ? sum + (b.finalPrice ?? b.totalPrice ?? 0)
          : sum, 0),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get ALL occupying bookings for a homestay's calendar view
// @route  GET /api/admin/homestays/:id/calendar-bookings
//
// Calendar must show every booking that occupies a time slot — regardless of
// pagination, filters, or schema version. This endpoint exists because the
// regular `getHomestayBookings` endpoint paginates and filters, which made
// some bookings invisible on the calendar.
//
// Returns:
//   - bookings with status "confirmed" or "pending"
//   - bookings whose `status` field is missing / null (legacy records) —
//     treated as "confirmed" for occupancy purposes
//   - cancelled bookings are NEVER returned (they don't occupy slots)
//
// Optionally accepts ?from=YYYY-MM-DD&to=YYYY-MM-DD to narrow the range to
// the currently visible month for better performance on large datasets.
// When `from`/`to` are present, returns every booking that overlaps the
// range (checkIn < to AND checkOut > from), so overnight bookings spanning
// the range edges are still included.
export const getHomestayCalendarBookings = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const homestayId = paramId(req.params.id);
    if (!homestayId || !/^[a-f\d]{24}$/i.test(homestayId)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }

    const homestay = await Homestay.findById(homestayId).select("_id");
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    const { from, to } = req.query as { from?: string; to?: string };

    const filter: Record<string, unknown> = {
      homestayId,
      status: { $in: OCCUPYING_STATUSES },
    };
    if (to && Number.isFinite(Date.parse(to))) filter.checkIn = { $lt: new Date(to) };
    if (from && Number.isFinite(Date.parse(from))) filter.checkOut = { $gt: new Date(from) };

    const bookings = await Booking.find(filter)
      .populate("userId", "name phone email")
      .select("_id checkIn checkOut status guests customerInfo userId homestayId hours adminNote note createdAt")
      .sort({ checkIn: 1 });

    res.json({ success: true, bookings });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Export homestay bookings to Excel
// @route  GET /api/admin/homestays/:id/export
export const exportHomestayBookings = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  try {
    const opts = { ...req.query, limit: "10000" } as BookingQueryOptions;

    const homestayId = paramId(req.params.id);
    const homestay = await Homestay.findById(homestayId).select("_id title pricing");
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    const dbQuery = buildBookingDbQuery(homestayId, opts);
    const docs = await Booking.find(dbQuery)
      .populate("userId", "name phone email role")
      .populate("createdBy", "name email role")
      .sort({ createdAt: -1 });

    const filtered = filterBookingRows(
      docs as Parameters<typeof filterBookingRows>[0],
      opts,
      homestay.pricing || [],
    );
    const sorted = sortBookingRows(
      filtered as Parameters<typeof sortBookingRows>[0],
      opts.sortBy,
      opts.order,
    );

    const excelBuffer = await generateBookingExcel(
      sorted,
      homestay.title || "Homestay",
      homestay.pricing || [],
    );

    const safeTitle = (homestay.title || "Report")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9_-]/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "Report";

    const dateStamp = new Date().toISOString().split("T")[0];
    const filename = `Booking-${safeTitle}-${dateStamp}.xlsx`;

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(excelBuffer);
  } catch (error: unknown) {
    handleError(res, error);
  }
};
