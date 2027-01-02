// Dedicated entry point. Do not load dotenv or inherit production integrations.
const vars = process.env;
const uri = vars.STAGING_MONGODB_URI ?? "";
const origin = vars.STAGING_WEB_ORIGIN ?? "";
const local = !vars.RENDER && uri === "mongodb://127.0.0.1:27189/bookingroom_staging";
if (!local && !/^mongodb\+srv:\/\/[^@/?#]+@[\w.-]+\.mongodb\.net\/bookingroom_staging(?:\?[^#]*)?$/.test(uri)) {
  throw new Error("Expected a dedicated Atlas URI for bookingroom_staging");
}
if (local ? origin !== "http://127.0.0.1:4179" :
    !/^https:\/\/cathomestay-web-staging(-[a-z0-9]+)*\.onrender\.com$/.test(origin)) {
  throw new Error("Invalid staging web origin");
}
for (const key of ["STAGING_JWT_SECRET", "STAGING_ADMIN_PASSWORD", "STAGING_GUEST_PASSWORD"]) {
  if ((vars[key]?.length ?? 0) < 32) throw new Error(`Set a random ${key} (32+ characters)`);
}
Object.assign(vars, {
  NODE_ENV: "production",
  APP_ENV: "staging",
  MONGODB_URI: uri,
  ALLOWED_ORIGINS: origin,
  JWT_SECRET: vars.STAGING_JWT_SECRET,
  RESEND_API_KEY: "",
  OTP_PREVIEW: "false",
  GOOGLE_CLIENT_ID: vars.STAGING_GOOGLE_CLIENT_ID ?? "",
  CLOUDINARY_CLOUD_NAME: vars.STAGING_CLOUDINARY_CLOUD_NAME ?? "",
  CLOUDINARY_API_KEY: vars.STAGING_CLOUDINARY_API_KEY ?? "",
  CLOUDINARY_API_SECRET: vars.STAGING_CLOUDINARY_API_SECRET ?? "",
  TRUST_PROXY: local ? "0" : "1",
});
delete vars.CLOUDINARY_URL;

const { default: mongoose } = await import("mongoose");
const { default: app } = await import("./app.js");
const { default: User } = await import("./models/User.js");
const { default: Homestay } = await import("./models/Homestay.js");
const { seedDefaultTemplates } = await import("./models/PricingTemplate.js");

async function start() {
  await mongoose.connect(uri, { dbName: "bookingroom_staging", maxPoolSize: 10 });
  await seedDefaultTemplates();
  for (const role of ["admin", "user"] as const) {
    const admin = role === "admin";
    const email = admin ? "admin@example.invalid" : "guest@example.invalid";
    const account = await User.findOne({ email }).select("+password") ??
      new User({ name: admin ? "Admin thử nghiệm" : "Khách thử nghiệm", email, role });
    const password = admin ? vars.STAGING_ADMIN_PASSWORD! : vars.STAGING_GUEST_PASSWORD!;
    if (account.isNew || !(await account.comparePassword(password))) {
      account.password = password;
      await account.save();
    }
    if (admin) {
      await Homestay.updateOne({ title: "Phòng thử nghiệm" }, { $setOnInsert: {
        description: "Dữ liệu mẫu. Không nhận chuyển khoản.", city: "Hà Nội",
        location: "Địa chỉ mẫu", price: 150000, maxGuests: 4, createdBy: account._id,
      } }, { upsert: true });
    }
  }
  app.listen(local ? 5019 : Number(vars.PORT ?? 10000), local ? "127.0.0.1" : "0.0.0.0",
    () => console.log("Staging API ready"));
}

start().catch((error) => {
  console.error("Staging initialization failed", error.name, error.code);
  process.exit(1);
});
