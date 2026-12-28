import { Response } from "express";
import Booking, { type IBooking } from "../models/Booking.js";
import Homestay from "../models/Homestay.js";
import { AuthRequest } from "../middlewares/auth.js";
import {
  isObjectId,
  parseBookingInput,
  computeBookingPrice,
  createBookingWithoutOverlap,
} from "../services/bookingService.js";
import { createNotificationHelper } from "./notificationController.js";
import { handleError } from "../utils/response.js";

// Serialize first because the model transform supplies defaults for missing fields.
const customerBooking = (booking: IBooking) => {
  const data = booking.toJSON();
  delete data.adminNote;
  return data;
};

// @desc   Create booking
// @route  POST /api/bookings
export const createBooking = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { homestayId, checkIn, checkOut, guests, note } = req.body;

    if (!homestayId || !checkIn || !checkOut || !guests) {
      res.status(400).json({ success: false, message: "Vui lòng điền đầy đủ thông tin" });
      return;
    }

    if (!isObjectId(homestayId)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }

    const homestay = await Homestay.findById(homestayId);
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    if (!homestay.isAvailable) {
      res.status(400).json({ success: false, message: "Homestay hiện không khả dụng" });
      return;
    }

    const { checkInDate, checkOutDate, guestCount } = parseBookingInput(
      checkIn,
      checkOut,
      guests,
      homestay.maxGuests,
    );

    if (checkInDate < new Date()) {
      res.status(400).json({ success: false, message: "Thời gian nhận phòng phải từ hiện tại trở đi" });
      return;
    }

    const { hours, basePrice, extraGuestFee, autoPrice } = computeBookingPrice(
      homestay,
      checkInDate,
      checkOutDate,
      guestCount,
    );

    const booking = await createBookingWithoutOverlap({
      userId: req.user?._id,
      homestayId,
      checkIn: checkInDate,
      checkOut: checkOutDate,
      hours,
      guests: guestCount,
      originalPrice: basePrice,
      extraGuestFee,
      finalPrice: autoPrice,
      totalPrice: autoPrice,
      note: typeof note === "string" ? note.slice(0, 1000) : "",
    });

    const populated = await booking.populate([
      { path: "homestayId", select: "title location images price pricing city" },
      { path: "userId", select: "name email phone" },
    ]);

    // Send notification to user
    await createNotificationHelper({
      userId: req.user!._id,
      title: "Đặt phòng thành công",
      message: `Bạn đã gửi yêu cầu đặt phòng "${homestay.title}". Đơn đặt phòng đã được ghi nhận.`,
      type: "booking_success",
      link: "/dashboard",
      metadata: { bookingId: booking._id, homestayId: homestay._id },
    });

    res.status(201).json({
      success: true,
      message: "Đặt phòng thành công",
      booking: customerBooking(populated),
    });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get user bookings
// @route  GET /api/bookings/my
export const getMyBookings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const bookings = await Booking.find({ userId: req.user?._id })
      .populate("homestayId", "title location images price city")
      .sort({ createdAt: -1 });

    res.json({ success: true, bookings: bookings.map(customerBooking) });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Cancel booking
// @route  PUT /api/bookings/:id/cancel
export const cancelBooking = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isObjectId(req.params.id)) {
      res.status(400).json({ success: false, message: "ID đặt phòng không hợp lệ" });
      return;
    }
    const booking = await Booking.findById(req.params.id);
    if (!booking) {
      res.status(404).json({ success: false, message: "Không tìm thấy đặt phòng" });
      return;
    }

    if (booking.userId.toString() !== req.user?._id.toString()) {
      res.status(403).json({ success: false, message: "Bạn không có quyền hủy đặt phòng này" });
      return;
    }

    if (booking.status === "cancelled") {
      res.status(400).json({ success: false, message: "Đặt phòng đã được hủy trước đó" });
      return;
    }

    if (booking.status === "completed") {
      res.status(400).json({ success: false, message: "Không thể hủy đặt phòng đã hoàn thành" });
      return;
    }

    booking.status = "cancelled";
    await booking.save();

    // Send cancellation notification
    await createNotificationHelper({
      userId: req.user!._id,
      title: "Hủy đặt phòng thành công",
      message: "Đơn đặt phòng đã được hủy theo yêu cầu của bạn.",
      type: "booking_cancelled",
      link: "/dashboard",
      metadata: { bookingId: booking._id },
    });

    res.json({ success: true, message: "Hủy đặt phòng thành công", booking: customerBooking(booking) });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get single booking
// @route  GET /api/bookings/:id
export const getBooking = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isObjectId(req.params.id)) {
      res.status(400).json({ success: false, message: "ID đặt phòng không hợp lệ" });
      return;
    }
    const booking = await Booking.findById(req.params.id)
      .populate("homestayId", "title location images price city")
      .populate("userId", "name email phone");

    if (!booking) {
      res.status(404).json({ success: false, message: "Không tìm thấy đặt phòng" });
      return;
    }

    if (
      booking.userId?._id?.toString() !== req.user?._id.toString() &&
      req.user?.role !== "admin"
    ) {
      res.status(403).json({ success: false, message: "Không có quyền truy cập" });
      return;
    }

    res.json({ success: true, booking: req.user?.role === "admin" ? booking : customerBooking(booking) });
  } catch (error: unknown) {
    handleError(res, error);
  }
};
