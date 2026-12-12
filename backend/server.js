/**
 * MeetScribe Backend — Server Entry Point
 * 
 * Imports the Express app from app.js and attaches
 * Socket.IO and HTTP server listeners.
 */
require("dotenv").config();
const path = require("path");
const http = require("http");
const { Server } = require("socket.io");
const { logger } = require("./utils/logger");
const { verifySocketToken } = require("./middleware/auth");
const { getSharedMeeting } = require("./services/storageService");
const apiRoutes = require("./routes/api");
const app = require("./app");

try {
  const sa = require(path.resolve(__dirname, "..", "serviceAccount.json"));
  logger.info("Service account loaded", { action: "auth_init", projectId: sa.project_id });
} catch (err) {
  logger.warn("Service account not loaded (CI/test environment)", { action: "auth_init" });
}

const server = http.createServer(app);

/* =======================
   SOCKET.IO
   ======================= */

const allowedOrigins = Array.from(
  new Set([process.env.FRONTEND_URL, "http://localhost:3000"].filter(Boolean))
);

const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST"],
  },
});

app.set("io", io);

/* =======================
   SOCKET AUTH & EVENTS
   ======================= */

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.split("Bearer ")[1];
    socket.user = await verifySocketToken(token);
    next();
  } catch (err) {
    logger.warn("Socket authentication rejected", { action: "socket_auth_error", error: err.message });
    next(new Error("Authentication required"));
  }
});

io.on("connection", (socket) => {
  logger.info("Socket client connected", { action: "socket_connect", socketId: socket.id, userId: socket.user?.uid });

  socket.on("join-session", async (sessionId) => {
    const allowed = await apiRoutes.canAccessSession(socket.user?.uid, sessionId);
    if (!allowed) {
      logger.warn("Unauthorized socket join-session attempt", {
        action: "socket_join_denied",
        sessionId,
        userId: socket.user?.uid,
      });
      socket.emit("bot-error", { message: "Unauthorized to access this meeting session" });
      return;
    }

    socket.join(sessionId);
    logger.info("Socket joined session", { action: "socket_join", sessionId, socketId: socket.id, userId: socket.user?.uid });
  });

  socket.on("disconnect", () => {
    logger.info("Socket client disconnected", { action: "socket_disconnect", socketId: socket.id });
  });
});

/* =======================
   PUBLIC SHARE ROUTE
   ======================= */

app.get("/api/share/:sessionId", async (req, res) => {
  try {
    const { sessionId } = req.params;
    const sharedMeeting = await getSharedMeeting(sessionId);
    if (sharedMeeting) {
      return res.json(sharedMeeting);
    }

    return res.status(404).json({ error: "Shared meeting not found" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

/* =======================
   START SERVER
   ======================= */

const PORT = process.env.PORT || 8080;

server.listen(PORT, "0.0.0.0", () => {
  logger.info(`Backend running on port ${PORT}`, { action: "server_startup", port: PORT });
});