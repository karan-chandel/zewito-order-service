const dns = require("dns");
try {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
} catch (_) {}

const mongoose = require("mongoose");
const { createServer } = require("http");
require("dotenv").config();
const app = require("./app");
const { PORT, ORDER_DB_URI, MDB_URI, API_VERSION } = require("./src/config/config");
const {
  startOrderLifecycleScheduler,
  stopOrderLifecycleScheduler,
} = require("./src/services/orderLifecycleJob");

const dbConnectionString =
  process.env.ORDER_DB_URI ||
  ORDER_DB_URI ||
  process.env.MDB_URI ||
  MDB_URI;

if (!dbConnectionString) {
  console.error("❌ Missing ORDER_DB_URI / MDB_URI environment variable.");
  process.exit(1);
}

async function main() {
  try {
    console.log("🔗 Connecting to MongoDB (Single Source of Truth: zewito-core-db)...");
    await mongoose.connect(dbConnectionString);
    const dbName = mongoose.connection.name || "zewito-core-db";
    console.log(`✅ Database Connected Successfully (${dbName})`);

    // Create HTTP server for Socket.io
    const server = createServer(app);

    // Initialize Socket.io
    const initializeSocket = require('./src/middlewares/socket');
    const io = initializeSocket(server);

    // Enable Socket.IO Admin UI only in explicit local development
    if (process.env.NODE_ENV === "development") {
      const { instrument } = require("@socket.io/admin-ui");
      instrument(io, {
        auth: false,
        mode: "development",
      });
    }

    // Make io accessible to routes
    app.set("io", io);

    server.listen(PORT, () => {
      console.log("==================================================");
      console.log(`🚀 zewito-order-service running at http://localhost:${PORT}`);
      console.log(`📖 API Version  : ${API_VERSION}`);
      console.log(`🌍 Environment  : ${process.env.NODE_ENV || "development"}`);
      console.log(`⚡ Realtime Engine: Socket.io + Redis Geospatial Engine`);
      console.log(`📋 Health Check : http://localhost:${PORT}/health`);
      console.log("==================================================");
    });

    // Start order SLA & stale-order lifecycle monitor (60s sweep)
    startOrderLifecycleScheduler(io, 60000);

    const shutdown = (signal) => {
      console.log(`🛑 Received ${signal}. Shutting down zewito-order-service...`);
      stopOrderLifecycleScheduler();
      server.close(() => {
        mongoose.connection.close(false).then(() => process.exit(0));
      });
    };
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));

  } catch (err) {
    console.error("❌ Startup Error in zewito-order-service:", err.message);
    process.exit(1);
  }
}

main();
