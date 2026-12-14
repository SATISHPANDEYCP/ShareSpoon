import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, describe, it, mock } from 'node:test';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { io as createClient } from 'socket.io-client';
import User from '../models/User.js';
import { configureNotificationSockets } from '../services/notificationSocket.js';
import { generateToken } from '../utils/tokenUtils.js';

describe('private notification sockets', { timeout: 10000 }, () => {
  const accounts = new Map();
  const previousSecret = process.env.JWT_SECRET;
  let io;
  let url;

  function account(overrides = {}) {
    const user = new User({ isActive: true, isBanned: false, ...overrides });
    accounts.set(user.id, user);
    return user;
  }

  function client(t, token, options = {}) {
    const socket = createClient(url, {
      transports: ['websocket'],
      auth: { token },
      autoConnect: false,
      reconnection: false,
      ...options
    });
    t.after(() => socket.disconnect());
    return socket;
  }

  async function connect(socket) {
    const connected = once(socket, 'connect');
    socket.connect();
    await connected;
  }

  before(async () => {
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    mock.method(User, 'findById', (id) => ({
      select: () => Promise.resolve(accounts.get(id) || null)
    }));
    const httpServer = createServer();
    io = new Server(httpServer);
    configureNotificationSockets(io);
    await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + httpServer.address().port;
  });

  after(async () => {
    await io.close();
    mock.restoreAll();
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  });

  for (const [scenario, token] of [
    ['missing token', () => undefined],
    ['invalid token', () => 'invalid'],
    ['expired token', () => jwt.sign({ id: account().id }, process.env.JWT_SECRET, { expiresIn: -1 })],
    ['unknown account', () => generateToken(new User().id)],
    ['banned account', () => generateToken(account({ isBanned: true }).id)],
    ['inactive account', () => generateToken(account({ isActive: false }).id)]
  ]) {
    it('denies a connection with ' + scenario, async (t) => {
      const socket = client(t, token());
      const denied = once(socket, 'connect_error');
      socket.connect();
      const [error] = await denied;
      assert.equal(error.message, 'Unauthorized');
      assert.equal(io.sockets.sockets.size, 0);
    });
  }

  it('delivers personal notifications only to the intended account', async (t) => {
    const users = [account(), account()];
    const clients = users.map(user => client(t, generateToken(user.id)));
    await Promise.all(clients.map(connect));

    const received = [[], []];
    const flushed = clients.map((socket, index) => {
      const peer = io.sockets.sockets.get(socket.id);
      assert.deepEqual(peer.rooms, new Set([socket.id, 'user_' + users[index].id]));
      assert.equal(peer.listenerCount('join'), 0);
      socket.on('newRequest', message => received[index].push(message));
      return once(socket, 'test-complete');
    });
    users.forEach((user, index) => io.to('user_' + user.id).emit('newRequest', index));
    io.emit('test-complete');
    await Promise.all(flushed);
    assert.deepEqual(received, [[0], [1]]);
  });

  it('rejoins the verified account room after a transport reconnect', async (t) => {
    const user = account();
    const socket = client(t, generateToken(user.id), { reconnection: true, reconnectionDelay: 10 });
    await connect(socket);
    const connectedAgain = once(socket, 'connect');
    io.sockets.sockets.get(socket.id).conn.close();
    await connectedAgain;
    const delivered = once(socket, 'requestAccepted');
    io.to('user_' + user.id).emit('requestAccepted', 'accepted');
    assert.deepEqual(await delivered, ['accepted']);
  });
});
