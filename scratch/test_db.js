import mongoose from "mongoose";
import "dotenv/config";

const dbUrl = process.env.DATABASE_URL || process.env.MONGO_URI;
console.log("Connecting to:", dbUrl ? dbUrl.split("@")[1] : "undefined");

mongoose.connect(dbUrl)
  .then(() => {
    console.log("✅ MongoDB connected successfully!");
    process.exit(0);
  })
  .catch((err) => {
    console.error("❌ MongoDB connection error:", err);
    process.exit(1);
  });
