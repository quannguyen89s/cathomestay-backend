import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import mongoose from "mongoose";

// Opt in with RUN_BOOKING_DB_TESTS=1. Never connect to the configured application database.
test("booking lifecycle", { skip: process.env.RUN_BOOKING_DB_TESTS !== "1" }, async (t) => {
  const database = "test_booking_" + randomUUID().replaceAll("-", "");
  const port = process.env.TEST_MONGO_PORT === "27189" ? 27189 : 27017;
  const uri = "mongodb://127.0.0.1:" + port + "/" + database;
  const password = randomUUID();
  Object.assign(process.env, { MONGODB_URI: uri, JWT_SECRET: randomUUID(), TRUST_PROXY: "0" });
  const { default: app } = await import("../app.js");
  const { default: Booking } = await import("../models/Booking.js");
  const { default: User } = await import("../models/User.js");
  const { default: Homestay } = await import("../models/Homestay.js");
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 4000 });
  t.after(async () => {
    try {
      if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/api/";
  const request = (token = "") => async (
    path: string, method = "GET", body?: object, expected = 200,
  ) => {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, method + " " + path);
    return response.json();
  };
  const [host, guest] = await User.create([
    { name: "Host", email: "host@example.invalid", password, role: "admin" },
    { name: "Guest", email: "guest@example.invalid", password },
  ]);
  const login = async (email: string) =>
    request((await request()("auth/login", "POST", { email, password })).token);
  const admin = await login(host.email);
  const customer = await login(guest.email);
  const roomData = {
    title: "Room", description: "Test", location: "Test", city: "HCM", price: 649000,
    maxGuests: 4, createdBy: host._id,
  };
  const rule = { type: "hourly", maxHours: 2, price: 150000 };
  const room = await Homestay.create({ ...roomData, pricing: [rule] });
  const stay = {
    homestayId: room.id, userId: guest.id, guests: 3,
    checkIn: "2090-01-01T10:00:00+07:00", checkOut: "2090-01-01T12:00:00+07:00",
  };
  const roomPath = "admin/homestays/" + room.id;

  await t.test("budget and sort use the cheapest active rule before pagination", async () => {
    await Homestay.create({
      ...roomData, title: "Other", pricing: [{ ...rule, isActive: false }, { ...rule, price: 219000 }],
    });
    await Homestay.create({ ...roomData, title: "Daily", price: 249000 });
    const result = await customer("homestays?maxPrice=200000");
    assert.deepEqual(result.homestays.map((h: { _id: string }) => h._id), [room.id]);
    const last = await customer("homestays?sortBy=price_desc&limit=1&page=3&maxPrice=250000");
    assert.equal(last.pagination.total, 3);
    assert.equal(last.homestays[0]._id, room.id);
  });

  await t.test("internal notes, agreed prices, status notifications and cancellation", async () => {
    const { booking } = await admin("admin/bookings", "POST", {
      ...stay, finalPrice: 110000, status: "pending",
    }, 201);
    const path = "bookings/" + booking._id;
    const edited = await admin("admin/" + path, "PUT", { ...stay, adminNote: "private" });
    const b = edited.booking;
    assert.deepEqual([b.originalPrice, b.extraGuestFee, b.finalPrice], [150000, 80000, 110000]);
    assert.equal(b.adminNote, "private");
    await admin("admin/" + path, "PUT", { status: "confirmed" });
    await admin("admin/" + path + "/status", "PUT", { status: "confirmed" });
    const { notifications } = await customer("notifications");
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].type, "booking_confirmed");
    assert.equal("adminNote" in (await customer("bookings/my")).bookings[0], false);
    assert.equal("adminNote" in (await customer(path)).booking, false);
    assert.equal("adminNote" in (await customer(path + "/cancel", "PUT")).booking, false);
    assert.equal((await admin("admin/" + path)).booking.adminNote, "private");
  });

  await t.test("missing and null status hold a slot for both calendars and conflict checks", async () => {
    const { booking } = await customer("bookings", "POST", stay, 201);
    assert.equal(booking.finalPrice, 230000);
    assert.equal(booking.originalPrice, 150000);
    assert.equal("adminNote" in booking, false);
    for (const patch of [{ $unset: { status: 1 } }, { $set: { status: null } }]) {
      await Booking.updateOne({ _id: booking._id }, patch);
      const calendar = await admin(roomPath + "/calendar-bookings");
      assert.equal(calendar.bookings.length, 1);
      const day = await customer("homestays/" + room.id + "/booked-slots?date=2090-01-01");
      assert.equal(day.slots.length, 1);
      await customer("bookings", "POST", stay, 409);
    }
  });

  await t.test("revenue includes every matching page and excludes cancelled orders", async () => {
    await admin("admin/bookings", "POST", {
      ...stay, guests: 2, checkIn: stay.checkOut, checkOut: "2090-01-01T14:00:00+07:00",
    }, 201);
    for (const query of ["page=1", "page=2", "customerName=Guest&page=2", "status=confirmed"]) {
      const result = await admin(roomPath + "/bookings?limit=1&" + query);
      assert.equal(result.bookings.length, 1);
      assert.equal(result.totalRevenue, 380000);
    }
    assert.equal((await admin(roomPath + "/bookings?status=cancelled")).totalRevenue, 0);
  });
});
