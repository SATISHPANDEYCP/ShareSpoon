import { getUserFromToken } from '../middleware/authMiddleware.js';

export const configureNotificationSockets = (io) => {
  io.use(async (socket, next) => {
    try {
      const user = await getUserFromToken(socket.handshake.auth.token);
      if (!user?.isActive || user.isBanned) {
        return next(new Error('Unauthorized'));
      }
      socket.data.userId = user.id;
    } catch {
      return next(new Error('Unauthorized'));
    }
    next();
  });

  io.on('connection', (socket) => {
    socket.join(`user_${socket.data.userId}`);
  });
};
