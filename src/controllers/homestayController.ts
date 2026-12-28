import { Request, Response } from "express";
import Homestay from "../models/Homestay.js";
import type { IPricingTier } from "../models/Homestay.js";
import Booking from "../models/Booking.js";
import { AuthRequest } from "../middlewares/auth.js";
import { isObjectId, OCCUPYING_STATUSES } from "../services/bookingService.js";
import { uploadImage, deleteImage, getPublicIdFromUrl } from "../utils/cloudinary.js";
import { validatePricingRules, sortTiers } from "../utils/pricingUtils.js";
import fs from "fs";
import { escapeRegex } from "../utils/escapeRegex.js";
import { handleError } from "../utils/response.js";

// @desc   Get all homestays with search & filter
// @route  GET /api/homestays
export const getHomestays = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      search,
      city,
      minPrice,
      maxPrice,
      guests,
      page = "1",
      limit = "9",
      sortBy = "default",
    } = req.query;

    const query: Record<string, unknown> = { isAvailable: true };

    if (typeof search === "string" && search.trim()) {
      query.$text = { $search: search.slice(0, 100) };
    }
    if (typeof city === "string" && city.trim()) {
      query.city = { $regex: escapeRegex(city.slice(0, 100)), $options: "i" };
    }
    const budget: { $gte?: number; $lte?: number } = {};
    if (minPrice) budget.$gte = Number(minPrice);
    if (maxPrice) budget.$lte = Number(maxPrice);
    if (!Object.values(budget).every(Number.isFinite)) {
      res.status(400).json({ success: false, message: "Mức giá không hợp lệ" });
      return;
    }
    if (guests) {
      query.maxGuests = { $gte: Number(guests) };
    }

    const pageNum = Math.max(1, parseInt(page as string) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit as string) || 9));
    const skip = (pageNum - 1) * limitNum;

    let sortObj: Record<string, 1 | -1> = { createdAt: -1 };
    if (sortBy === "price_asc") {
      sortObj = { startingPrice: 1, createdAt: -1 };
    } else if (sortBy === "price_desc") {
      sortObj = { startingPrice: -1, createdAt: -1 };
    } else if (sortBy === "rating") {
      sortObj = { rating: -1, createdAt: -1 };
    }

    // Match the price advertised on room cards before filtering, sorting and paging.
    const activePrices = {
      $map: {
        input: { $filter: {
          input: { $ifNull: ["$pricing", []] },
          as: "rule",
          cond: { $ne: ["$$rule.isActive", false] },
        } },
        as: "rule",
        in: "$$rule.price",
      },
    };
    const [result] = await Homestay.aggregate([
      { $match: query },
      { $set: { startingPrice: { $ifNull: [{ $min: activePrices }, "$price"] } } },
      ...(Object.keys(budget).length ? [{ $match: { startingPrice: budget } }] : []),
      { $facet: {
        rows: [
          { $sort: { ...sortObj, _id: -1 } },
          { $skip: skip },
          { $limit: limitNum },
          { $unset: "startingPrice" },
        ],
        count: [{ $count: "total" }],
      } },
    ]);
    const total = result.count[0]?.total ?? 0;
    const homestays = await Homestay.populate(result.rows, { path: "createdBy", select: "name" });

    res.json({
      success: true,
      homestays,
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

// @desc   Get single homestay
// @route  GET /api/homestays/:id
export const getHomestay = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isObjectId(req.params.id)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }
    const homestay = await Homestay.findById(req.params.id).populate(
      "createdBy",
      "name"
    );
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }
    res.json({ success: true, homestay });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Create homestay (admin)
// @route  POST /api/homestays
export const createHomestay = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      title,
      description,
      price,
      pricing,
      location,
      city,
      amenities,
      maxGuests,
      bedrooms,
      bathrooms,
    } = req.body;

    // Parse and validate pricing tiers
    let parsedPricing: IPricingTier[] = [];
    if (pricing) {
      parsedPricing = typeof pricing === "string" ? JSON.parse(pricing) : pricing;
      const err = validatePricingRules(parsedPricing);
      if (err) {
        res.status(400).json({ success: false, message: err });
        return;
      }
      parsedPricing = sortTiers(parsedPricing);
    }

    const images: string[] = [];

    if (req.files && Array.isArray(req.files)) {
      for (const file of req.files as Express.Multer.File[]) {
        try {
          const url = await uploadImage(file.path);
          images.push(url);
          fs.unlinkSync(file.path);
        } catch (err) {
          console.error("Upload image error:", err);
        }
      }
    }

    const homestay = await Homestay.create({
      title,
      description,
      price: Number(price),
      pricing: parsedPricing,
      location,
      city,
      images,
      amenities: amenities ? JSON.parse(amenities) : [],
      maxGuests: Number(maxGuests),
      bedrooms: Number(bedrooms) || 1,
      bathrooms: Number(bathrooms) || 1,
      createdBy: req.user?._id,
    });

    res.status(201).json({ success: true, message: "Tạo homestay thành công", homestay });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Update homestay (admin)
// @route  PUT /api/homestays/:id
export const updateHomestay = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isObjectId(req.params.id)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }
    const homestay = await Homestay.findById(req.params.id);
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    // Whitelist: never let the body overwrite createdBy, rating, reviewCount, images, …
    const EDITABLE = [
      "title", "description", "price", "pricing", "location", "city",
      "amenities", "maxGuests", "bedrooms", "bathrooms", "isAvailable",
    ];
    const updates: Record<string, unknown> = {};
    for (const key of EDITABLE) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    if (updates.bedrooms) updates.bedrooms = Number(updates.bedrooms);
    if (updates.bathrooms) updates.bathrooms = Number(updates.bathrooms);
    if (typeof updates.isAvailable === "string") updates.isAvailable = updates.isAvailable === "true";

    if (updates.amenities && typeof updates.amenities === "string") {
      updates.amenities = JSON.parse(updates.amenities);
    }
    if (updates.price) updates.price = Number(updates.price);
    if (updates.maxGuests) updates.maxGuests = Number(updates.maxGuests);

    // Parse and validate pricing tiers if provided
    if (updates.pricing !== undefined) {
      const parsedPricing: IPricingTier[] =
        typeof updates.pricing === "string"
          ? JSON.parse(updates.pricing)
          : (updates.pricing as IPricingTier[]);
      const err = validatePricingRules(parsedPricing);
      if (err) {
        res.status(400).json({ success: false, message: err });
        return;
      }
      updates.pricing = sortTiers(parsedPricing);
    }

    // Upload new images if any
    if (req.files && Array.isArray(req.files) && req.files.length > 0) {
      const newImages: string[] = [];
      for (const file of req.files as Express.Multer.File[]) {
        try {
          const url = await uploadImage(file.path);
          newImages.push(url);
          fs.unlinkSync(file.path);
        } catch (err) {
          console.error("Upload image error:", err);
        }
      }
      updates.images = [...(homestay.images || []), ...newImages];
    }

    const updated = await Homestay.findByIdAndUpdate(req.params.id, updates, {
      new: true,
      runValidators: true,
    });

    res.json({ success: true, message: "Cập nhật homestay thành công", homestay: updated });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Delete homestay (admin)
// @route  DELETE /api/homestays/:id
export const deleteHomestay = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isObjectId(req.params.id)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }
    const homestay = await Homestay.findById(req.params.id);
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    // Delete images from cloudinary
    for (const imageUrl of homestay.images) {
      try {
        const publicId = getPublicIdFromUrl(imageUrl);
        await deleteImage(publicId);
      } catch (err) {
        console.error("Delete image error:", err);
      }
    }

    await homestay.deleteOne();
    res.json({ success: true, message: "Xóa homestay thành công" });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Delete specific image from homestay
// @route  DELETE /api/homestays/:id/images
export const deleteHomestayImage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!isObjectId(req.params.id)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }
    const { imageUrl } = req.body;
    const homestay = await Homestay.findById(req.params.id);
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    if (typeof imageUrl !== "string" || !homestay.images.includes(imageUrl)) {
      res.status(400).json({ success: false, message: "Ảnh không thuộc homestay này" });
      return;
    }

    const publicId = getPublicIdFromUrl(imageUrl);
    await deleteImage(publicId);

    homestay.images = homestay.images.filter((img) => img !== imageUrl);
    await homestay.save();

    res.json({ success: true, message: "Xóa ảnh thành công", homestay });
  } catch (error: unknown) {
    handleError(res, error);
  }
};

// @desc   Get booked time slots for a homestay on a specific calendar date
// @route  GET /api/homestays/:id/booked-slots?date=YYYY-MM-DD
export const getBookedSlots = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isObjectId(req.params.id)) {
      res.status(400).json({ success: false, message: "ID homestay không hợp lệ" });
      return;
    }
    const { date } = req.query;

    if (!date || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.status(400).json({ success: false, message: "Tham số date không hợp lệ (YYYY-MM-DD)" });
      return;
    }

    const homestay = await Homestay.findById(req.params.id).select("_id");
    if (!homestay) {
      res.status(404).json({ success: false, message: "Không tìm thấy homestay" });
      return;
    }

    // Treat date as Vietnam local time (UTC+7) to match what the user sees on their calendar
    const startOfDay = new Date(`${date}T00:00:00+07:00`);
    const endOfDay = new Date(+startOfDay + 24 * 60 * 60 * 1000);

    const bookings = await Booking.find({
      homestayId: req.params.id,
      status: { $in: OCCUPYING_STATUSES },
      checkIn: { $lt: endOfDay },
      checkOut: { $gt: startOfDay },
    }).select("checkIn checkOut");

    const slots = bookings.map((b) => ({
      checkIn: b.checkIn.toISOString(),
      checkOut: b.checkOut.toISOString(),
    }));

    res.json({ success: true, slots });
  } catch (error: unknown) {
    handleError(res, error);
  }
};
