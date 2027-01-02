import assert from "node:assert/strict";

// Never send test passwords or write bookings until the staging API identifies itself.
const base = process.env.STAGING_API_URL ?? "http://127.0.0.1:5019/api";
if (base !== "http://127.0.0.1:5019/api" && base !== "https://cathomestay-api-staging-q89-74e3.onrender.com/api") {
  throw new Error("Unknown staging API");
}
const origin = base.startsWith("http:") ? "http://127.0.0.1:4179" : "https://cathomestay-web-staging-q89-74e3.onrender.com";
async function request(path, status, { method = "GET", token, body } = {}) {
  const res = await fetch(base + path, {
    method, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Origin: origin, "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, status, method + " " + path + " returned " + res.status);
  assert.equal(res.headers.get("access-control-allow-origin"), origin);
  return res.json();
}
const ready = await fetch(base + "/ready", { redirect: "error", signal: AbortSignal.timeout(90000) });
assert.equal(ready.status, 200);
assert.equal((await ready.json()).environment, "staging");
const login = async (name, password) => {
  assert.ok(password, "Set staging test passwords");
  const data = await request("/auth/login", 200, { method: "POST", body: { email: name + "@example.invalid", password } });
  return data.token;
};
const admin = await login("admin", process.env.STAGING_ADMIN_PASSWORD);
const token = await login("guest", process.env.STAGING_GUEST_PASSWORD);
await request("/admin/stats", 200, { token: admin });
await request("/admin/stats", 403, { token });
const room = (await request("/homestays?limit=100", 200)).homestays.find(r => r.title === "Phòng thử nghiệm");
assert.ok(room);
const body = { homestayId: room._id, guests: 2, checkIn: new Date(Date.now() + 86400000), checkOut: new Date(Date.now() + 93600000) };
const { booking } = await request("/bookings", 201, { method: "POST", body, token });
try {
  await request("/bookings", 409, { method: "POST", body, token });
} finally {
  const result = await request("/bookings/" + booking._id + "/cancel", 200, { method: "PUT", token });
  assert.equal(result.booking.status, "cancelled");
}
console.log("Staging ready, CORS, login, admin roles, booking, overlap and cancellation passed.");
