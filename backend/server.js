import 'dotenv/config';
import express from 'express';
import mongoose from 'mongoose';
import { once } from 'node:events';
import cors from 'cors';
import morgan from 'morgan';
import { createServer } from 'http';
import { Server } from 'socket.io';

// Import configurations
import connectDB from './config/db.js';
import configureCloudinary from './config/cloudinary.js';
import { startMediaCleanupJob } from './services/mediaCleanupService.js';
import { startRatingReminderJob } from './services/ratingReminderService.js';
import { configureNotificationSockets } from './services/notificationSocket.js';

// Import routes
import authRoutes from './routes/authRoutes.js';
import userRoutes from './routes/userRoutes.js';
import postRoutes from './routes/postRoutes.js';
import requestRoutes from './routes/requestRoutes.js';
import reviewRoutes from './routes/reviewRoutes.js';
import adminRoutes from './routes/adminRoutes.js';

// Import middleware
import { errorHandler } from './middleware/errorHandler.js';

// Initialize Express app
const app = express();
const httpServer = createServer(app);

// Initialize Socket.IO
const io = new Server(httpServer, {
  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    methods: ['GET', 'POST'],
    credentials: true
  }
});

// Middleware
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:5173',
  credentials: true
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan('dev')); // HTTP request logger

// Make io accessible to routes
app.set('io', io);

configureNotificationSockets(io);

// Health check route
app.get('/', (req, res) => {
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.connected) {
    return res.status(503).json({ success: false, message: 'Database connection unavailable' });
  }
  res.json({
    success: true,
    message: '🍕 Share Spoon API is running!',
    version: '1.0.0'
  });
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/posts', postRoutes);
app.use('/api/requests', requestRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/admin', adminRoutes);

// Error handling middleware (must be last)
app.use(errorHandler);

try {
  await connectDB();
  configureCloudinary();
  httpServer.listen(process.env.PORT || 5000);
  await once(httpServer, 'listening');
  startMediaCleanupJob();
  startRatingReminderJob();

  const port = httpServer.address().port;
  console.log(`\n🚀 Server running on port ${port}`);
  console.log(`🌍 Environment: ${process.env.NODE_ENV}`);
  console.log(`📡 API URL: http://localhost:${port}`);
  console.log(`🔗 Frontend URL: ${process.env.FRONTEND_URL}\n`);
} catch (error) {
  console.error(`❌ Backend startup failed: ${error.message}`);
  process.exit(1);
}

// Handle unhandled promise rejections
process.on('unhandledRejection', (err) => {
  console.error(`❌ Unhandled Rejection: ${err.message}`);
  // Close server & exit process
  httpServer.close(() => process.exit(1));
});

export { io };
