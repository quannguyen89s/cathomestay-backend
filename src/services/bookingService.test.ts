import "../config/env.js"; // pins TZ=Asia/Ho_Chi_Minh, same as production
import { test } from "node:test";
import assert from "node:assert/strict";
import type { IPricingRule } from "../models/Homestay.js";
import { computeBookingPrice, parseBookingInput, parsePriceOverride } from "./bookingService.js";
import { escapeRegex } from "../utils/escapeRegex.js";

const rules: IPricingRule[] = [
  { name: "COMBO 2H", type: "hourly", maxHours: 2, price: 150_000, isActive: true },
  { name: "COMBO 4H", type: "hourly", maxHours: 4, price: 250_000, isActive: true },
  { name: "COMBO 8H", type: "hourly", maxHours: 8, price: 400_000, isActive: true },
  { name: "NGÀY ĐÊM", type: "daynight", startHour: 14, endHour: 11, price: 500_000, isActive: true },
  { name: "QUA ĐÊM", type: "overnight", startHour: 21, endHour: 10, price: 350_000, isActive: true },
];
const homestay = { pricing: rules, price: 500_000 };
const at = (iso: string) => new Date(`${iso}+07:00`);

test("hourly combos", () => {
  assert.equal(computeBookingPrice(homestay, at("2026-12-01T10:00:00"), at("2026-12-01T12:00:00"), 2).autoPrice, 150_000);
  assert.equal(computeBookingPrice(homestay, at("2026-12-01T10:00:00"), at("2026-12-01T13:00:00"), 2).autoPrice, 250_000);
});

test("overnight uses Vietnam wall-clock hour regardless of server timezone", () => {
  // 21:00 VN = 14:00 UTC; must still match the 21h overnight combo
  const r = computeBookingPrice(homestay, at("2026-12-01T21:00:00"), at("2026-12-02T09:00:00"), 2);
  assert.equal(r.basePrice, 350_000);
  assert.equal(r.hours, 12);
});

test("extra guest fee beyond 2 guests", () => {
  const r = computeBookingPrice(homestay, at("2026-12-01T10:00:00"), at("2026-12-01T12:00:00"), 4);
  assert.equal(r.basePrice, 150_000);
  assert.equal(r.extraGuestFee, 160_000);
  assert.equal(r.autoPrice, 310_000);
});

test("parseBookingInput rejects bad input", () => {
  const ok = ["2026-12-01T10:00:00Z", "2026-12-01T12:00:00Z"] as const;
  assert.throws(() => parseBookingInput("nope", ok[1], 2, 4), /không hợp lệ/);
  assert.throws(() => parseBookingInput(ok[1], ok[0], 2, 4), /phải sau/);
  assert.throws(() => parseBookingInput(ok[0], ok[1], 0, 4), /≥ 1/);
  assert.throws(() => parseBookingInput(ok[0], ok[1], "abc", 4), /≥ 1/);
  assert.throws(() => parseBookingInput(ok[0], ok[1], 1.5, 4), /≥ 1/);
  assert.throws(() => parseBookingInput(ok[0], ok[1], 5, 4), /tối đa 4/);
  assert.equal(parseBookingInput(ok[0], ok[1], "3", 4).guestCount, 3);
});

test("parsePriceOverride", () => {
  assert.equal(parsePriceOverride(""), undefined);
  assert.equal(parsePriceOverride("200000"), 200_000);
  assert.throws(() => parsePriceOverride(-1));
  assert.throws(() => parsePriceOverride("abc"));
});

test("escapeRegex neutralises regex syntax", () => {
  assert.ok(new RegExp(escapeRegex("(a+)+$")).test("x(a+)+$"));
});
