import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, describe, it, mock } from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import { google } from 'googleapis';
import User from '../models/User.js';
import authRoutes from '../routes/authRoutes.js';

describe('password reset challenges', { skip: !process.env.SHARESPOON_TEST_MONGO }, () => {
  const dbName = 'sharespoon_reset_' + randomUUID().replaceAll('-', '');
  const email = 'reset@example.com';
  const messages = [];
  let server;
  before(async () => {
    await mongoose.connect(process.env.SHARESPOON_TEST_MONGO, { dbName });
    await User.create({ email, name: 'Fixture', password: 'initial-password', emailVerified: true });
    Object.assign(process.env, { EMAIL: 'mail@example.com', CLIENT_ID: 'test', CLIENT_SECRET: 'test', REFRESH_TOKEN: 'test' });
    mock.method(google, 'gmail', () => ({ users: { messages: { send: async ({ requestBody }) => {
      const body = Buffer.from(requestBody.raw, 'base64url').toString();
      messages.push(body.match(/>\s*(\d{6})\s*<\/div>/)[1]);
    } } } }));
    const app = express();
    app.use(express.json(), authRoutes);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });
  after(async () => {
    mock.restoreAll();
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.db?.databaseName === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  async function submit(route, body) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, ...body })
    });
    return response.status;
  }
  it('limits concurrent attempts, respects resend cooldown and consumes a fresh code once', async () => {
    const issue = () => submit('forgot-password', {});
    const verify = otp => submit('reset-password', { otp, newPassword: 'updated-password' });
    assert.deepEqual(await Promise.all([issue(), issue()]), [200, 200]);
    assert.equal(messages.length, 1);
    const wrong = messages[0] === '123456' ? '234567' : '123456';
    const wrongAttempts = await Promise.all(Array.from({ length: 6 }, () => verify(wrong)));
    assert.ok(wrongAttempts.every(status => status === 400));
    assert.equal(await issue(), 200);
    assert.equal(messages.length, 1);
    assert.equal(await verify(messages[0]), 400);
    const locked = await User.findOne({ email }).select('+passwordResetOtpAttempts +password');
    assert.equal(locked.passwordResetOtpAttempts, 5);
    assert.equal(await locked.comparePassword('initial-password'), true);

    await User.updateOne({ email }, { passwordResetRequestedAt: new Date(Date.now() - 61000) });
    assert.equal(await issue(), 200);
    assert.equal(messages.length, 2);
    // Challenges issued before the counter was introduced also get an attempt budget.
    await User.updateOne({ email }, { $unset: { passwordResetOtpAttempts: '' } });
    assert.deepEqual((await Promise.all([verify(messages[1]), verify(messages[1])])).sort(), [200, 400]);
    assert.equal(await verify(messages[1]), 400);
    const updated = await User.findOne({ email }).select('+password');
    assert.equal(await updated.comparePassword('updated-password'), true);
  });
});
