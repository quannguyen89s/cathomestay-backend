import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import mongoose from "mongoose";
import nodemailer from "nodemailer";
import { OAuth2Client } from "google-auth-library";

// Isolated test process. Never read a real SMTP account or application database.
Object.assign(process.env, {
  NODE_ENV: "production", JWT_SECRET: randomUUID(), GOOGLE_CLIENT_ID: "test",
  EMAIL_USER: "test", EMAIL_PASS: "test", EMAIL_HOST: "smtp.gmail.com",
  EMAIL_PORT: "587", EMAIL_SECURE: "false",
});

test("deployment check reports only a status and does not send email", async (t) => {
  const { verifySmtp } = await import("../utils/emailService.js");
  let failure = "";
  t.mock.method(nodemailer, "createTransport", () => ({
    async verify() {
      if (failure) throw Object.assign(new Error("private SMTP response"), { code: failure });
      return true;
    },
  }));
  assert.equal(await verifySmtp(), "OK");
  failure = "EAUTH";
  assert.equal(await verifySmtp(), "EAUTH");
  failure = "unexpected response";
  assert.equal(await verifySmtp(), "FAILED");
});

test("Gmail retries only a pre-delivery timeout, using the same message over TLS", async (t) => {
  const { sendOtpEmail } = await import("../utils/emailService.js");
  const ports: number[] = [];
  let failure = "CONNECT_TIMEOUT";
  t.mock.method(nodemailer, "createTransport", (options: { port: number; secure: boolean; connectionTimeout: number }) => {
    assert.ok(options.connectionTimeout <= 6000);
    assert.equal(options.secure, options.port === 465);
    ports.push(options.port);
    return {
      async sendMail() {
        if (options.port === 587) throw Object.assign(new Error(), { code: "ETIMEDOUT", timeoutType: failure });
      },
    };
  });
  const send = () => sendOtpEmail("qa@example.invalid", "123456", "Test", "verify");
  await send();
  assert.deepEqual(ports, [587, 465]);
  failure = "SOCKET_TIMEOUT";
  await assert.rejects(send, { statusCode: 503 });
  assert.deepEqual(ports, [587, 465, 587]);
});

// Set RUN_AUTH_DB_TESTS=1 with MongoDB on localhost to exercise real Mongoose writes.
test("registration and OTP lifecycle", { skip: process.env.RUN_AUTH_DB_TESTS !== "1" }, async (t) => {
  const { default: auth } = await import("../routes/auth.js");
  const { default: User } = await import("../models/User.js");
  const database = "test_registration_" + randomUUID().replaceAll("-", "");
  await mongoose.connect("mongodb://127.0.0.1:27017/" + database, { serverSelectionTimeoutMS: 4000 });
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
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail({ subject }: { subject: string }) {
      if (fail) throw new Error("SMTP unavailable");
      latest = subject.slice(-6);
      assert.match(latest, /^\d{6}$/);
    },
  }));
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
