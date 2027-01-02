import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import mongoose from "mongoose";
import { OAuth2Client } from "google-auth-library";

// Use a placeholder credential and intercept all delivery attempts.
Object.assign(process.env, {
  NODE_ENV: "production", JWT_SECRET: randomUUID(), GOOGLE_CLIENT_ID: "test",
  RESEND_API_KEY: "test-key", RESEND_FROM: "Test <no-reply@example.invalid>",
});

test("both OTP emails use Resend with one recipient and a bounded wait", async (t) => {
  const { sendOtpEmail } = await import("../utils/emailService.js");
  const sent: Array<{subject: string; html: string; text: string}> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), "Bearer test-key");
    assert.equal(headers.get("content-type"), "application/json");
    const body = JSON.parse(String(init.body));
    assert.equal(body.from, process.env.RESEND_FROM);
    assert.deepEqual(body.to, ["qa@example.invalid"]);
    sent.push(body);
    return Response.json({ id: randomUUID() });
  });
  await sendOtpEmail("qa@example.invalid", "123456", "<Test>", "verify");
  await sendOtpEmail("qa@example.invalid", "654321", "Test", "reset");
  assert.equal(sent.length, 2);
  assert.match(sent[0].html, /&lt;Test&gt;/);
  assert.match(sent[0].html, /123456/);
  assert.match(sent[1].text, /654321/);
  assert.notEqual(sent[0].subject, sent[1].subject);
  assert.doesNotMatch(sent[0].subject, /123456/);
});

test("provider failures, timeout and missing IDs never count as delivery", async (t) => {
  const { sendOtpEmail } = await import("../utils/emailService.js");
  const failed = [
    () => Response.json({ message: "private response" }, { status: 403 }),
    () => Response.json({ message: "quota" }, { status: 429 }),
    () => Response.json({}),
    () => new Response("unavailable", { status: 502 }),
    () => { throw new DOMException("timeout", "TimeoutError"); },
  ];
  const log = t.mock.method(console, "error", () => {});
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => failed[calls++]());
  for (const _ of failed) {
    await assert.rejects(sendOtpEmail("qa@example.invalid", "123456", "Test", "verify"), { statusCode: 503 });
  }
  assert.equal(calls, failed.length);
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(c => c.arguments)), /123456|qa@|test-key|private response/);
});

test("missing API key blocks production delivery without logging the code", async (t) => {
  const { env } = await import("../config/env.js");
  const { sendOtpEmail } = await import("../utils/emailService.js");
  const key = env.RESEND_API_KEY;
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const log = t.mock.method(console, "log", () => {});
  try {
    Object.assign(env, { RESEND_API_KEY: "" });
    await assert.rejects(sendOtpEmail("qa@example.invalid", "123456", "Test", "verify"), { statusCode: 503 });
    assert.equal(request.mock.callCount(), 0);
    assert.equal(log.mock.callCount(), 0);
  } finally {
    Object.assign(env, { RESEND_API_KEY: key });
  }
});

// Set RUN_AUTH_DB_TESTS=1 with MongoDB on localhost to exercise real Mongoose writes.
test("registration and OTP lifecycle", { skip: process.env.RUN_AUTH_DB_TESTS !== "1" }, async (t) => {
  const { default: auth } = await import("../routes/auth.js");
  const { default: User } = await import("../models/User.js");
  const database = "test_registration_" + randomUUID().replaceAll("-", "");
  const port = process.env.TEST_MONGO_PORT === "27189" ? 27189 : 27017;
  await mongoose.connect("mongodb://127.0.0.1:" + port + "/" + database, { serverSelectionTimeoutMS: 4000 });
  t.after(async () => {
    try {
      if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });
  await User.init();
  const app = express();
  app.use(express.json());
  app.use("/auth", auth);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port + "/auth/";
  let fail = false;
  let latest = "";
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith(base)) return localFetch(url, init);
    assert.equal(url, "https://api.resend.com/emails");
    if (fail) return Response.json({ message: "delivery error" }, { status: 503 });
    const body = JSON.parse(String(init.body));
    latest = body.text.match(/\b\d{6}\b/)?.[0] ?? "";
    assert.match(latest, /^\d{6}$/);
    return Response.json({ id: randomUUID() });
  });
  const account = { name: "Test", email: "qa@example.invalid", password: "sample-password" };
  async function post(route: string, body: object, status: number) {
    const res = await fetch(base + route, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, status, route + ": " + result.message);
    return result;
  }

  await t.test("failed email does not create or overwrite a registration", async () => {
    fail = true;
    await post("register", account, 503);
    assert.equal(await User.countDocuments(), 0);
    fail = false;
    const pending = await post("register", account, 201);
    assert.equal(pending.token, undefined);
    assert.equal(pending.code, "EMAIL_NOT_VERIFIED");
    fail = true;
    await post("login", account, 503);
    fail = false;
    const verified = await post("verify-email", { ...account, otp: latest }, 200);
    assert.ok(verified.token);
    await post("verify-email", { ...account, otp: latest }, 400);
    await post("register", account, 400);
    await post("login", account, 200);
  });

  await t.test("reset requests cannot replace or consume a registration code", async () => {
    const other = { ...account, email: "other@example.invalid" };
    await post("register", other, 201);
    const otp = latest;
    await post("reset-password", { email: other.email, otp, newPassword: "another-password" }, 400);
    await post("forgot-password", { email: other.email }, 200);
    const stale = await User.findOne({ email: other.email }).select("+password").orFail();
    assert.equal(stale.emailVerification, undefined);
    assert.equal(stale.passwordReset, undefined);
    await post("verify-email", { ...other, otp }, 200);
    stale.password = "stale-password";
    await assert.rejects(stale.save(), mongoose.Error.VersionError);
    const saved = await User.findById(stale._id).select("+passwordReset +emailVerification +password").orFail();
    assert.ok(await saved.comparePassword(other.password));
    assert.equal(saved.passwordReset, undefined);
    assert.equal(saved.emailVerification, undefined);
  });

  await t.test("five failures burn only the old code, resend allows verification", async () => {
    const other = { ...account, email: "resend@example.invalid" };
    await post("register", other, 201);
    for (let i = 0; i < 5; i++) await post("verify-email", { ...other, otp: "000000" }, 400);
    await post("verify-email", { ...other, otp: latest }, 400);
    await post("login", other, 403);
    await post("verify-email", { ...other, otp: latest }, 200);
  });

  await t.test("reset codes expire, can be renewed and are consumed only once", async () => {
    const { email } = account;
    const newPassword = "new-sample-password";
    await post("forgot-password", { email }, 200);
    await User.updateOne({ email }, { $set: { "passwordReset.expires": new Date(0) } });
    await post("reset-password", { email, otp: latest, newPassword }, 400);
    await post("forgot-password", { email }, 200);
    await post("reset-password", { email, otp: latest, newPassword }, 200);
    await post("reset-password", { email, otp: latest, newPassword }, 400);
    const saved = await User.findOne({ email }).select("+password").orFail();
    assert.ok(await saved.comparePassword(newPassword));
  });

  await t.test("Google discards pending registration details and codes", async () => {
    const other = { ...account, email: "google@example.invalid", phone: "0900000000" };
    await post("register", other, 201);
    t.mock.method(OAuth2Client.prototype, "verifyIdToken", async () => ({
      getPayload: () => ({ email_verified: true, email: other.email, sub: "test", name: "Google" }),
    }));
    const result = await post("google", { credential: "test" }, 200);
    assert.equal(result.user.name, "Google");
    assert.equal(result.user.phone, "");
    const saved = await User.findOne({ email: other.email }).select("+password +emailVerification").orFail();
    assert.equal(saved.password, undefined);
    assert.equal(saved.emailVerification, undefined);
  });
});
