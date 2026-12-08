
// config/db.js

const mongoose = require("mongoose");

const connectDB = async () => {

  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is missing in .env");
  }

  try {

    await mongoose.connect(process.env.MONGO_URI, {
      serverSelectionTimeoutMS: 15000,
      connectTimeoutMS: 15000,
      family: 4
    });

    console.log("✅ MongoDB Connected Successfully");

    mongoose.connection.on("disconnected", () => {
      console.warn("⚠️ MongoDB disconnected");
    });

    mongoose.connection.on("reconnected", () => {
      console.log("✅ MongoDB reconnected");
    });

    mongoose.connection.on("error", (error) => {
      console.error("MongoDB error:", error.message);
    });

    return true;

  } catch (error) {

    console.error("❌ MongoDB Connection Failed:");
    console.error(error.message);

    throw error;
  }
};

module.exports = connectDB;
