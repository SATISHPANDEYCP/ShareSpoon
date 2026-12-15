import { cleanupQueuedMedia } from '../services/mediaCleanupService.js';
import Review from '../models/Review.js';
import userRoutes from '../routes/userRoutes.js';
import adminRoutes from '../routes/adminRoutes.js';
import { cloudinary } from '../config/cloudinary.js';
import PendingMediaDeletion from '../models/PendingMediaDeletion.js';
import postRoutes from '../routes/postRoutes.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, describe, it, mock } from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import { google } from 'googleapis';
import FoodPost from '../models/FoodPost.js';
import Request from '../models/Request.js';
import User from '../models/User.js';
import requestRoutes from '../routes/requestRoutes.js';
import reviewRoutes from '../routes/reviewRoutes.js';
import { generateToken } from '../utils/tokenUtils.js';

describe('request stock transactions', { skip: !process.env.SHARESPOON_TEST_REPLICA_SET }, () => {
  const dbName = 'sharespoon_stock_' + randomUUID().replaceAll('-', '');
  const owner = new mongoose.Types.ObjectId();
  const guests = Array.from({ length: 4 }, () => new mongoose.Types.ObjectId());
  const events = [];
  let server, url;

  before(async () => {
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    Object.assign(process.env, { EMAIL: 'test@example.invalid', CLIENT_ID: 'test', CLIENT_SECRET: 'test', REFRESH_TOKEN: 'test' });
    mock.method(google, 'gmail', () => ({ users: { messages: { send: async () => ({}) } } }));
    await mongoose.connect(process.env.SHARESPOON_TEST_REPLICA_SET, { dbName, serverSelectionTimeoutMS: 5000 });
    await Promise.all([FoodPost.init(), Request.init(), User.init()]);
    await Promise.all([owner, ...guests].map((_id, i) => User.create({
      _id, name: 'Fixture ' + i, email: 'user' + i + '@example.com', password: 'test-only-password'
    })));
    const app = express();
    app.use(express.json());
    app.set('io', { to: room => ({ emit: event => events.push({ room, event }) }) });
    app.use('/users', userRoutes);
    app.use('/admin', adminRoutes);
    app.use('/posts', postRoutes);
    app.use('/requests', requestRoutes);
    app.use('/reviews', reviewRoutes);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = 'http://127.0.0.1:' + server.address().port + '/requests/';
  });

  after(async () => {
    mock.restoreAll();
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.db?.databaseName === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  async function action(method, path, user, body = {}) {
    const response = await fetch(url + path, {
      method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + generateToken(user) },
      body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  }

  async function listing(stock, quantities) {
    const post = await FoodPost.create({
      donor: owner, title: 'Fixture', description: 'Rice', foodType: 'Grains', quantity: stock + ' servings',
      totalQuantity: stock, availableQuantity: stock, expiryTime: new Date(Date.now() + 3600000),
      pickupLocation: { type: 'Point', coordinates: [77, 28] }
    });
    const ids = [];
    for (const [i, requestedQuantity] of quantities.entries()) {
      const reply = await action('POST', post.id, guests[i], { requestedQuantity });
      assert.equal(reply.status, 201, JSON.stringify(reply.data));
      ids.push(reply.data.request._id);
    }
    events.length = 0;
    return { post, ids };
  }

  const accept = (id, body) => action('PUT', id + '/accept', owner, body);
  const cancel = (id, index) => action('DELETE', id, guests[index]);
  const stockLeft = async post => (await FoodPost.findById(post._id)).availableQuantity;

  it('recovers removed posts with their existing requests, stock and expiry', async () => {
    const admin = await User.create({ name: 'Moderator', email: randomUUID() + '@example.com',
      password: 'fixture-password', role: 'admin' });
    const { post, ids: [id] } = await listing(4, [1]);
    const path = '../admin/posts/' + post.id;
    const recover = user => action('PUT', path + '/recover', user);
    const inFeed = async () => {
      const response = await fetch(new URL('../posts', url));
      assert.equal(response.status, 200);
      return (await response.json()).posts.some(item => item._id === post.id);
    };
    assert.equal((await accept(id)).status, 200);
    assert.equal((await action('DELETE', path, admin.id)).status, 200);
    assert.equal((await recover(owner)).status, 403);
    assert.equal(await inFeed(), false);
    assert.equal((await recover(admin.id)).status, 200);
    assert.equal((await recover(admin.id)).status, 200);
    assert.equal(await inFeed(), true);
    assert.equal(await stockLeft(post), 3);
    assert.equal((await Request.findById(id)).status, 'accepted');
    assert.equal((await action('DELETE', path + '/permanent', admin.id)).status, 409);

    assert.equal((await action('DELETE', path, admin.id)).status, 200);
    await FoodPost.updateOne({ _id: post._id }, { expiryTime: new Date(Date.now() - 60000) });
    assert.equal((await recover(admin.id)).status, 200);
    assert.equal(await inFeed(), false);
    assert.equal((await FoodPost.findById(post.id)).toJSON().status, 'expired');
    assert.equal((await action('DELETE', path, admin.id)).status, 200);
    assert.equal((await action('DELETE', path + '/permanent', admin.id)).status, 200);
    assert.equal((await recover(admin.id)).status, 404);
  });

  it('permanently deletes only a removed post and its dependencies after admin authorization', async t => {
    const admin = await User.create({ name: 'Moderator', email: randomUUID() + '@example.com',
      password: 'fixture-password', role: 'admin' });
    const { post, ids } = await listing(5, [1, 2]);
    const other = await listing(3, [1]);
    const publicId = 'fixture/' + randomUUID();
    await FoodPost.updateOne({ _id: post._id }, { images: [{ url: '/fixture.png', publicId }] });
    for (const [id, rating] of [[ids[0], 5], [other.ids[0], 3]]) {
      await Request.updateOne({ _id: id }, { status: 'completed' });
      const review = await action('POST', '../reviews/' + id, guests[0], { rating, comment: 'Fixture pickup' });
      assert.equal(review.status, 201, JSON.stringify(review.data));
    }
    const path = '../admin/posts/' + post.id;
    const purge = user => action('DELETE', path + '/permanent', user);
    const destroy = t.mock.method(cloudinary.uploader, 'destroy', async () => ({ result: 'ok' }));
    assert.equal((await purge(admin.id)).status, 409);
    assert.equal((await action('DELETE', path, admin.id)).status, 200);
    assert.equal((await purge(owner)).status, 403);
    const failedWrite = t.mock.method(Review, 'deleteAndRefreshRatings', async () => { throw new Error('Fixture write failure'); });
    assert.equal((await purge(admin.id)).status, 500);
    failedWrite.mock.restore();
    assert.equal((await FoodPost.findById(post.id)).isRemoved, true);
    assert.equal(await Request.countDocuments({ post: post._id }), 2);
    assert.equal(await Review.countDocuments({ post: post._id }), 1);
    assert.equal(destroy.mock.callCount(), 0);

    const replies = await Promise.all([purge(admin.id), purge(admin.id)]);
    assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 404]);
    assert.equal(await FoodPost.exists({ _id: post._id }), null);
    assert.equal(await Request.countDocuments({ post: post._id }), 0);
    assert.equal(await Review.countDocuments({ post: post._id }), 0);
    assert.ok(await FoodPost.exists({ _id: other.post._id }));
    assert.ok(await Request.exists({ _id: other.ids[0] }));
    const donor = await User.findById(owner);
    assert.equal(donor.totalReviews, 1);
    assert.equal(donor.rating, 3);
    assert.deepEqual(destroy.mock.calls.map(call => call.arguments), [[publicId]]);
  });

  it('preserves allocations across donor edits and concurrent approvals', async () => {
    const { post, ids: [first, second] } = await listing(10, [4, 2]);
    const edit = body => action('PUT', '../posts/' + post.id, owner, body);
    assert.equal((await accept(first)).status, 200);
    assert.equal((await edit({ totalQuantity: 7 })).data.post.availableQuantity, 3);
    assert.equal((await edit({ totalQuantity: 3 })).status, 400);
    assert.equal((await edit({ availableQuantity: 7 })).status, 400);
    const results = await Promise.all([edit({ totalQuantity: 8 }), accept(second)]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.equal(await stockLeft(post), 2);
    assert.equal((await edit({ totalQuantity: 6 })).data.post.status, 'reserved');
    assert.equal((await edit({ totalQuantity: 10 })).data.post.status, 'available');
  });

  for (const asAdmin of [false, true]) {
    it('releases only the deleted account reservations via ' + (asAdmin ? 'admin' : 'self') + ' deletion', async t => {
      const target = await User.create({ name: 'Deletion fixture', email: randomUUID() + '@test.com',
        password: 'fixture-password', avatarPublicId: 'fixture/' + randomUUID() });
      const { post, ids: [other] } = await listing(8, [2]);
      const ownRequest = (await action('POST', post.id, target.id, { requestedQuantity: 3 })).data.request._id;
      assert.equal((await accept(other)).status, 200);
      assert.equal((await accept(ownRequest)).status, 200);
      const donated = await listing(2, [1]);
      await FoodPost.updateOne({ _id: donated.post._id }, { donor: target._id });
      const admin = await User.create({ name: 'Test admin', email: randomUUID() + '@test.com',
        password: 'fixture-password', role: 'admin' });
      const destroy = t.mock.method(cloudinary.uploader, 'destroy', async publicId => {
        assert.equal(publicId, target.avatarPublicId);
        assert.equal(await User.exists({ _id: target._id }), null);
        return { result: 'ok' };
      });
      const reply = asAdmin
        ? await action('DELETE', '../admin/users/' + target.id, admin.id)
        : await action('DELETE', '../users/me', target.id);
      assert.equal(reply.status, 200, JSON.stringify(reply.data));
      const updated = await FoodPost.findById(post.id);
      assert.equal(updated.availableQuantity, 6);
      assert.equal(String(updated.acceptedRequest), other);
      assert.equal(String(updated.receiver), String(guests[0]));
      assert.deepEqual(updated.activeRequests.map(String), [other]);
      assert.equal(await Request.exists({ _id: ownRequest }), null);
      assert.equal(await FoodPost.exists({ _id: donated.post.id }), null);
      assert.equal(await Request.countDocuments({ post: donated.post.id }), 0);
      assert.equal(await User.exists({ _id: target.id }), null);
      assert.equal(destroy.mock.callCount(), 1);
      assert.equal(await PendingMediaDeletion.countDocuments({ _id: target.avatarPublicId }), 0);
      if (asAdmin) assert.equal((await action('DELETE', '../admin/users/' + admin.id, admin.id)).status, 400);
    });
  }

  it('rolls back a failed deletion and retries media cleanup only after commit', async t => {
    const target = await User.create({ name: 'Rollback fixture', email: randomUUID() + '@test.com',
      password: 'fixture-password', avatarPublicId: 'fixture/' + randomUUID() });
    const { post } = await listing(5, []);
    const id = (await action('POST', post.id, target.id, { requestedQuantity: 3 })).data.request._id;
    assert.equal((await accept(id)).status, 200);
    const destroy = t.mock.method(cloudinary.uploader, 'destroy', async () => { throw new Error('Fixture media outage'); });
    const write = t.mock.method(User.prototype, 'deleteOne', async () => { throw new Error('Fixture write failure'); });
    assert.equal((await action('DELETE', '../users/me', target.id)).status, 500);
    assert.equal(await stockLeft(post), 2);
    assert.equal((await Request.findById(id)).status, 'accepted');
    assert.equal(destroy.mock.callCount(), 0);
    write.mock.restore();

    assert.equal((await action('DELETE', '../users/me', target.id)).status, 200);
    assert.equal(await stockLeft(post), 5);
    assert.equal(await PendingMediaDeletion.countDocuments({ _id: target.avatarPublicId }), 1);
    assert.equal(destroy.mock.callCount(), 1);
    destroy.mock.mockImplementation(async () => ({ result: 'ok' }));
    await cleanupQueuedMedia();
    assert.equal(destroy.mock.callCount(), 2);
    assert.equal(await PendingMediaDeletion.countDocuments({ _id: target.avatarPublicId }), 0);
  });

  for (const kind of ['deadline', 'manual']) {
    it('blocks new requests and pending approvals after ' + kind + ' expiry', async () => {
      const { post, ids: [pending] } = await listing(2, [1]);
      const change = kind === 'manual' ? { status: 'expired' } : { expiryTime: new Date(Date.now() - 1000) };
      await FoodPost.updateOne({ _id: post._id }, change);
      const submitted = await action('POST', post.id, guests[1], { requestedQuantity: 1 });
      const approved = await accept(pending);
      for (const reply of [submitted, approved]) {
        assert.equal(reply.status, 400);
        assert.match(reply.data.message, /expired/i);
      }
      assert.equal(await stockLeft(post), 2);
      assert.equal(await Request.countDocuments({ post: post._id }), 1);
      assert.equal((await Request.findById(pending)).status, 'pending');
      assert.deepEqual(events, []);
      assert.equal((await cancel(pending, 0)).status, 200);
      assert.equal((await FoodPost.findById(post._id)).toJSON().status, 'expired');
    });
  }

  it('rolls back an approval if the deadline passes before the final stock write', async (t) => {
    const { post, ids: [pending] } = await listing(1, [1]);
    const deadline = Date.now() + 1200;
    await FoodPost.updateOne({ _id: post._id }, { expiryTime: new Date(deadline) });
    const save = FoodPost.prototype.save;
    const delayed = t.mock.method(FoodPost.prototype, 'save', async function (...args) {
      await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 50));
      return save.apply(this, args);
    });
    const reply = await accept(pending);
    assert.equal(delayed.mock.callCount(), 1);
    assert.equal(reply.status, 400);
    assert.match(reply.data.message, /expired/i);
    assert.equal(await stockLeft(post), 1);
    assert.equal((await Request.findById(pending)).status, 'pending');
    assert.deepEqual(events, []);
  });

  it('allocates the last serving once and only notifies affected users', async () => {
    const { post, ids } = await listing(1, [1, 1, 1]);
    await action('PUT', ids[2] + '/reject', owner);
    events.length = 0;
    const replies = await Promise.all(ids.slice(0, 2).map(id => accept(id)));
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 400]);
    assert.equal(await stockLeft(post), 0);
    assert.equal(await Request.countDocuments({ post: post._id, status: 'accepted' }), 1);
    assert.equal(await Request.countDocuments({ post: post._id, status: 'rejected' }), 2);
    const winner = replies.findIndex(r => r.status === 200);
    assert.deepEqual(events, [
      { room: 'user_' + guests[winner], event: 'requestAccepted' },
      { room: 'user_' + guests[1 - winner], event: 'requestRejected' }
    ]);
  });

  it('deducts and restores a partial approval exactly once across duplicate submissions', async () => {
    const { post, ids: [id] } = await listing(5, [4]);
    const replies = await Promise.all([accept(id, { approvedQuantity: 2 }), accept(id, { approvedQuantity: 2 })]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 400]);
    assert.equal(await stockLeft(post), 3);
    const cancellations = await Promise.all([cancel(id, 0), cancel(id, 0)]);
    assert.deepEqual(cancellations.map(r => r.status).sort(), [200, 400]);
    assert.equal(await stockLeft(post), 5);
    assert.equal((await Request.findById(id)).status, 'cancelled');
    const retry = await action('POST', post.id, guests[0], { requestedQuantity: 5 });
    assert.equal(retry.status, 201);
    assert.equal(retry.data.request._id, id);
    assert.equal((await accept(id)).status, 200);
    assert.equal(await stockLeft(post), 0);
  });

  it('preserves both allocations when two approvals fit', async () => {
    const { post, ids } = await listing(5, [2, 3]);
    const replies = await Promise.all(ids.map(id => accept(id)));
    assert.deepEqual(replies.map(r => r.status), [200, 200]);
    assert.equal(await stockLeft(post), 0);
    assert.equal(await Request.countDocuments({ post: post._id, status: 'accepted' }), 2);
  });

  it('rolls back request, automatic rejections and stock on a failed write', async (t) => {
    const { post, ids } = await listing(1, [1, 1]);
    const failure = t.mock.method(FoodPost.prototype, 'save', async () => { throw new Error('Test write failure'); });
    const failed = await accept(ids[0]);
    failure.mock.restore();
    assert.equal(failed.status, 500);
    assert.equal(await stockLeft(post), 1);
    assert.equal(await Request.countDocuments({ post: post._id, status: 'pending' }), 2);
    assert.deepEqual(events, []);
    assert.equal((await accept(ids[0])).status, 200);
  });

  it('keeps cancellation and pickup mutually exclusive', async () => {
    const { post, ids: [id] } = await listing(1, [1]);
    assert.equal((await accept(id)).status, 200);
    await Request.updateOne({ _id: id }, { pickupConfirmationOtp: '123456', pickupConfirmationOtpExpiry: new Date(Date.now() + 60000) });
    const replies = await Promise.all([cancel(id, 0), action('PUT', id + '/confirm', owner, { otp: '123456' })]);
    assert.deepEqual(replies.map(r => r.status).sort(), [200, 400]);
    const cancelled = replies[0].status === 200;
    assert.equal((await Request.findById(id)).status, cancelled ? 'cancelled' : 'completed');
    assert.equal(await stockLeft(post), cancelled ? 1 : 0);
  });

  it('enforces donor ownership and handles quantities from legacy posts', async () => {
    const { post, ids: [id] } = await listing(5, [3]);
    await FoodPost.collection.updateOne({ _id: post._id }, {
      $unset: { availableQuantity: '', totalQuantity: '' }, $set: { quantity: '2/5 servings available' }
    });
    assert.equal((await action('PUT', id + '/accept', guests[0])).status, 403);
    assert.equal((await accept(id)).status, 400);
    assert.equal((await accept(id, { approvedQuantity: 2 })).status, 200);
    const saved = await FoodPost.findById(post._id);
    assert.equal(saved.totalQuantity, 5);
    assert.equal(saved.availableQuantity, 0);
  });
});
