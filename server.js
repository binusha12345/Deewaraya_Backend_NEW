
// server.js
require("dotenv").config();

const fs = require("fs");
const https = require("https");
const express = require("express");
const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const cors = require("cors");
const path = require("path");

const User = require("./models/User");
const connectDB = require("./config/db");

// Services
const {
  updateAllMarketPrices
} = require("./services/marketService");

const {
  scrapeCFHCFishPrices
} = require("./services/cfhcScraperService");

const {
  notifyOwnerDriverOffline
} = require("./services/offlineAlertService");

// Routes Imports
const translateRoutes = require("./routes/translateRoutes");
const financeRoutes = require("./routes/financeRoutes");

// ==================== ENVIRONMENT CHECK ====================

console.log("\n✅ Environment Check:");
console.log("PORT:", process.env.PORT || 5000);
console.log("MongoDB:", process.env.MONGO_URI ? "✓ Set" : "✗ Missing");
console.log("JWT Secret:", process.env.JWT_SECRET ? "✓ Set" : "✗ Missing");
console.log("Email Host:", process.env.EMAIL_HOST || "Not configured");
console.log("Email User:", process.env.EMAIL_USER || "Not configured");

// ==================== EXPRESS APP ====================

const app = express();

// ==================== HTTPS SERVER ====================

const tlsDirectory = path.join(__dirname, "..", "client");

const keyPath = path.join(
  tlsDirectory,
  "10.57.89.85+2-key.pem"
);

const certPath = path.join(
  tlsDirectory,
  "10.57.89.85+2.pem"
);

// Check SSL certificate files
if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
  console.error("❌ HTTPS certificate files not found.");
  console.error("Expected location:", tlsDirectory);
  process.exit(1);
}

const server = https.createServer(
  {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath)
  },
  app
);

// ==================== CORS ORIGINS ====================

const allowedOrigins = [
  "https://localhost:5173",
  "https://127.0.0.1:5173",
  "https://10.57.89.85:5173"
];

// ==================== SOCKET.IO ====================

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST"]
  }
});

app.set("io", io);

// Transport socket services
require("./services/transport/notify").setIo(io);

const {
  attachTransportSocket
} = require("./services/transport/socket");

// Message service
const messageService = require("./services/messageService");
messageService.setIo(io);

// ==================== SOCKET AUTHENTICATION ====================

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;

    if (!token) {
      return next(new Error("Authentication required"));
    }

    if (!process.env.JWT_SECRET) {
      return next(new Error("JWT_SECRET is not configured"));
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const user = await User.findById(decoded.id)
      .select("_id role name");

    if (!user) {
      return next(new Error("User not found"));
    }

    socket.data.userId = String(user._id);
    socket.data.userRole = user.role;
    socket.data.userName = user.name;

    next();

  } catch (error) {
    console.error("Socket authentication error:", error.message);
    next(new Error("Invalid authentication"));
  }
});

// ==================== SOCKET CONNECTION ====================

io.on("connection", (socket) => {

  console.log(`🔌 Socket connected: ${socket.data.userName}`);

  // Fish transportation module
  attachTransportSocket(io, socket);

  // Boat messages
  messageService.attachMessageSocket(io, socket);

  // Owner room
  if (socket.data.userRole === "owner") {
    socket.join(`owner:${socket.data.userId}`);
  }

  // Driver room
  if (socket.data.userRole === "driver") {
    socket.join(`driver:${socket.data.userId}`);
  }

  // Register driver
  socket.on("register-driver", (data = {}) => {

    if (!data.boatId) {
      return;
    }

    socket.data.boatId = data.boatId;
    socket.data.driverName =
      data.driverName || socket.data.userName;

    socket.data.latitude = data.latitude ?? null;
    socket.data.longitude = data.longitude ?? null;
    socket.data.placeName = data.placeName || null;

    console.log(
      `⚓ Driver (${socket.data.driverName}) registered for boat: ${data.boatId}`
    );
  });

  // Driver location updates
  socket.on("driver-location", (data = {}) => {

    if (!socket.data.boatId) {
      return;
    }

    socket.data.latitude =
      data.latitude ?? socket.data.latitude;

    socket.data.longitude =
      data.longitude ?? socket.data.longitude;

    socket.data.placeName =
      data.placeName || socket.data.placeName;

    socket.data.lastSeenAt = new Date();
  });

  // Driver disconnect
  socket.on("disconnect", () => {

    if (!socket.data.boatId) {
      return;
    }

    console.log(
      `📡 Driver for boat ${socket.data.boatId} went OFFLINE.`
    );

    Promise.resolve(
      notifyOwnerDriverOffline(
        socket.data.boatId,
        {
          driverName: socket.data.driverName,
          latitude: socket.data.latitude,
          longitude: socket.data.longitude,
          placeName: socket.data.placeName,
          offlineAt: new Date()
        },
        io
      )
    ).catch((error) => {
      console.error(
        "Driver offline notification error:",
        error.message
      );
    });
  });
});

// ==================== MIDDLEWARE ====================

// CORS
app.use(
  cors({
    origin: true,
    methods: [
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS"
    ],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "ngrok-skip-browser-warning"
    ],
    credentials: true
  })
);

// Body parsers - use only once
app.use(express.json({ limit: "50mb" }));

app.use(
  express.urlencoded({
    extended: true,
    limit: "50mb"
  })
);

// Static uploads
app.use(
  "/uploads",
  express.static(path.join(__dirname, "uploads"))
);

// Request logging
app.use((req, res, next) => {
  console.log(`📨 ${req.method} ${req.url}`);
  next();
});

// ==================== API ROUTES ====================

app.use("/api/vessel", require("./routes/boatRoutes"));
app.use("/api/vessels", require("./routes/boatRoutes"));
app.use("/api/auth", require("./routes/authRoutes"));
app.use("/api/boats", require("./routes/boatRoutes"));

app.use("/api/weather", require("./routes/weatherRoutes"));
app.use("/api/admin", require("./routes/adminRoutes"));
app.use("/api/tracking", require("./routes/trackingRoutes"));
app.use("/api/trips", require("./routes/tripRoutes"));
app.use("/api/notifications", require("./routes/notificationRoutes"));
app.use("/api/signal", require("./routes/signalRoutes"));
app.use("/api/emergency", require("./routes/emergencyRoutes"));

app.use("/api/finance", financeRoutes);
app.use("/api/financial", financeRoutes);

app.use("/api/transport", require("./routes/transportRoutes"));
app.use("/api/messages", require("./routes/messageRoutes"));
app.use("/api/settings", require("./routes/settingsRoutes"));
app.use("/api/dashboard", require("./routes/dashboardRoutes"));

app.use("/api/translate", translateRoutes);
app.use("/api/contact", require("./routes/contact"));

// ==================== ROOT ROUTE ====================

app.get("/", (req, res) => {
  res.status(200).send("Deewaraya API Running...");
});

// ==================== MARKET & FISH PRICE APIS ====================

app.get("/api/market-prices", (req, res) => {
  try {
    const dataPath = path.join(__dirname, "market-data.json");

    const rawData = fs.readFileSync(dataPath, "utf8");

    res.status(200).json({
      success: true,
      data: JSON.parse(rawData)
    });

  } catch (error) {
    console.error("Market price read error:", error.message);

    res.status(500).json({
      success: false,
      message: "Error reading market data"
    });
  }
});

app.get("/api/fish-prices", (req, res) => {
  try {
    const dataPath = path.join(__dirname, "cfhc-fish-data.json");

    const rawData = fs.readFileSync(dataPath, "utf8");

    res.status(200).json({
      success: true,
      data: JSON.parse(rawData)
    });

  } catch (error) {
    console.error("Fish price read error:", error.message);

    res.status(500).json({
      success: false,
      message: "Could not read price data"
    });
  }
});

// ==================== GLOBAL ERROR HANDLER ====================

app.use((err, req, res, next) => {

  console.error("❌ Global error:", err);

  if (res.headersSent) {
    return next(err);
  }

  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal Server Error"
  });
});

// ==================== BACKGROUND SERVICES ====================

function startBackgroundServices() {

  console.log("\n🔄 Starting background services...");

  // WhatsApp client
  try {
    require("./services/whatsappClient");
    console.log("✅ WhatsApp client initialized");
  } catch (error) {
    console.error(
      "❌ WhatsApp initialization failed:",
      error.message
    );
  }

  // Market price scraper
  Promise.resolve()
    .then(() => scrapeCFHCFishPrices())
    .catch((error) => {
      console.error(
        "CFHC scraper error:",
        error.message
      );
    });

  // Market price updater
  Promise.resolve()
    .then(() => updateAllMarketPrices())
    .catch((error) => {
      console.error(
        "Market price update error:",
        error.message
      );
    });

  // Monthly finance email job
  try {
    const {
      scheduleMonthlyFinanceEmails
    } = require("./jobs/monthlyFinanceJob");

    scheduleMonthlyFinanceEmails();

  } catch (error) {
    console.error(
      "Monthly finance job error:",
      error.message
    );
  }

  // Driver connection monitor
  try {
    const {
      startConnectionMonitor
    } = require("./jobs/connectionMonitor");

    startConnectionMonitor(io);

  } catch (error) {
    console.error(
      "Connection monitor error:",
      error.message
    );
  }

  // Weather message job
  try {
    const {
      startWeatherMessageJob
    } = require("./jobs/weatherMessageJob");

    startWeatherMessageJob();

  } catch (error) {
    console.error(
      "Weather message job error:",
      error.message
    );
  }

  // Scheduled message job
  try {
    const {
      startScheduledMessageJob
    } = require("./jobs/scheduledMessageJob");

    startScheduledMessageJob();

  } catch (error) {
    console.error(
      "Scheduled message job error:",
      error.message
    );
  }

  console.log("✅ Background service initialization completed");
}

// ==================== START SERVER ====================

const PORT = Number(process.env.PORT) || 5000;

async function startServer() {

  try {

    // Check required environment variables
    if (!process.env.MONGO_URI) {
      throw new Error("MONGO_URI is missing in .env");
    }

    if (!process.env.JWT_SECRET) {
      throw new Error("JWT_SECRET is missing in .env");
    }

    // Connect MongoDB BEFORE starting server
    console.log("\n🔄 Connecting to MongoDB Atlas...");

    await connectDB();

    console.log("✅ Database is ready");

    // Start background services after DB connection
    startBackgroundServices();

    // Start HTTPS server
    server.listen(PORT, "0.0.0.0", () => {

      console.log("\n🚀 Secure API running:");
      console.log(`   → https://localhost:${PORT}`);
      console.log(`   → https://127.0.0.1:${PORT}`);
      console.log(`   → https://dry-hyphen-grinning.ngrok-free.dev:${PORT}`);

      console.log("\n✅ Server started successfully\n");
    });

  } catch (error) {

    console.error("\n❌ Server startup failed:");
    console.error(error.message);

    console.error(
      "\nCheck MongoDB Atlas Network Access, database credentials and MONGO_URI."
    );

    process.exit(1);
  }
}

// Start application
startServer();
