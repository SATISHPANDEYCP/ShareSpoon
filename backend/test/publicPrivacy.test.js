import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import FoodPost from '../models/FoodPost.js';
import Request from '../models/Request.js';
import Review from '../models/Review.js';
import User from '../models/User.js';
import postRoutes from '../routes/postRoutes.js';
import requestRoutes from '../routes/requestRoutes.js';
import reviewRoutes from '../routes/reviewRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import adminRoutes from '../routes/adminRoutes.js';
import { publicFoodPost } from '../utils/publicPost.js';
import { effectivePostStatus } from '../utils/foodExpiry.js';
import { generateToken } from '../utils/tokenUtils.js';

const pickup = { type: 'Point', coordinates: [77.01, 28.01] };
const address = { fullAddress: 'Fixture pickup address' };

it('expires at the exact cutoff and preserves terminal history statuses', () => {
  const now = new Date();
  const post = new FoodPost({ expiryTime: now });
  assert.equal(post.isExpired(now), true);
  assert.equal(effectivePostStatus(post, now), 'expired');
  assert.equal(effectivePostStatus(post, new Date(now.getTime() - 1)), 'available');
  post.status = 'completed';
  assert.equal(effectivePostStatus(post, now), 'completed');
});

function assertPublic(post) {
  assert.ok(post.title);
  for (const field of ['pickupLocation', 'address', 'activeRequests', 'acceptedRequest', 'receiver']) {
    assert.equal(Object.hasOwn(post, field), false, field);
  }
  for (const field of ['phone', 'email', 'address', 'location']) {
    assert.equal(Object.hasOwn(post.donor, field), false, field);
  }
  for (const image of post.images) assert.deepEqual(Object.keys(image), ['url']);
}

it('serializes only public food and donor fields for listings and broadcasts', () => {
  const summary = publicFoodPost({
    title: 'Rice', donor: { name: 'Donor', email: 'fixture@example.invalid', phone: 'private' },
    pickupLocation: pickup, address, activeRequests: ['request'], distance: 1234,
    images: [{ url: '/rice.png', publicId: 'internal' }]
  });
  assertPublic(summary);
  assert.equal(summary.distanceKm, 2);
  assert.equal(Object.hasOwn(summary, 'distance'), false);
});

// Set SHARESPOON_TEST_MONGO to run the HTTP suite against a disposable fixture database.
describe('public API privacy', { skip: !process.env.SHARESPOON_TEST_MONGO }, () => {
  const dbName = 'sharespoon_test_' + randomUUID().replaceAll('-', '');
  const users = {};
  let server, baseUrl, post, broadcast;

  async function get(path, user, status = 200) {
    const headers = user ? { Authorization: 'Bearer ' + generateToken(user._id) } : {};
    const response = await fetch(baseUrl + path, { headers });
    assert.equal(response.status, status, path);
    return response.json();
  }

  before(async () => {
    process.env.JWT_SECRET = randomBytes(32).toString('hex');
    await mongoose.connect(process.env.SHARESPOON_TEST_MONGO, { dbName, serverSelectionTimeoutMS: 5000 });
    await Promise.all([FoodPost.init(), Request.init(), Review.init(), User.init()]);
    for (const name of ['owner', 'accepted', 'pending', 'other', 'banned']) {
      users[name] = await User.create({
        name, email: name + '@example.com', password: 'test-only-password', phone: 'fixture-phone',
        address: { street: 'private' }, isBanned: name === 'banned'
      });
    }
    post = await FoodPost.create({
      donor: users.owner._id, title: 'Fixture Rice', description: 'Cooked rice', foodType: 'Grains',
      quantity: '5 servings', expiryTime: new Date(Date.now() + 3600000), pickupLocation: pickup,
      address, receiver: users.accepted._id, images: [{ url: '/rice.png', publicId: 'private-id' }]
    });
    for (const name of ['accepted', 'pending', 'banned']) {
      const request = await Request.create({
        post: post._id, donor: users.owner._id, requester: users[name]._id,
        requestedQuantity: 1, status: name === 'pending' ? 'pending' : 'accepted', message: 'private request'
      });
      post.activeRequests.push(request._id);
    }
    await post.save();
    await Review.create({
      post: post._id, request: post.activeRequests[0], reviewer: users.accepted._id,
      reviewee: users.owner._id, type: 'donor', rating: 5, comment: 'Good pickup'
    });
    const app = express();
    app.use(express.json());
    app.set('io', { emit: (event, data) => { if (event === 'newPost') broadcast = data; } });
    app.use('/posts', postRoutes);
    app.use('/admin', adminRoutes);
    app.use('/requests', requestRoutes);
    app.use('/users', userRoutes);
    app.use('/reviews', reviewRoutes);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseUrl = 'http://127.0.0.1:' + server.address().port;
  });

  after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.db?.databaseName === dbName) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('serves food cards through feed, keyword and geographic search', async () => {
    for (const path of ['/posts', '/posts/search?q=Rice', '/posts?latitude=28&longitude=77']) {
      const { posts } = await get(path);
      assert.equal(posts.length, 1);
      assertPublic(posts[0]);
      if (path.includes('latitude')) assert.ok(posts[0].distanceKm > 0);
    }
  });

  it('filters expired food before pagination and reports its status on direct links', async () => {
    const late = await FoodPost.create({
      donor: users.owner._id, title: 'Fixture Rice Late', description: 'Rice', foodType: 'Grains',
      quantity: '1 serving', expiryTime: new Date(Date.now() - 1000), pickupLocation: pickup
    });
    try {
      for (const path of ['/posts?limit=1', '/posts?q=Rice', '/posts/search?q=Rice', '/posts?latitude=28&longitude=77']) {
        const result = await get(path);
        assert.deepEqual(result.posts.map(p => p._id), [post.id]);
        assert.equal(result.total, 1);
      }
      assert.equal((await get('/posts/' + late.id)).post.status, 'expired');
      assert.deepEqual((await get('/posts?status=expired&q=Late')).posts.map(p => p._id), [late.id]);
      const headers = { Authorization: 'Bearer ' + generateToken(users.owner._id), 'Content-Type': 'application/json' };
      const put = (suffix, body) => fetch(baseUrl + '/posts/' + late.id + suffix, {
        method: 'PUT', headers, body: JSON.stringify(body)
      });
      assert.equal((await put('/expire', {})).status, 200);
      assert.equal((await put('/unexpire', {})).status, 400);
      assert.equal((await put('', { expiryTime: null })).status, 400);
      assert.equal((await put('', { expiryTime: new Date(Date.now() + 3600000) })).status, 200);
      assert.equal((await put('/unexpire', {})).status, 200);
      assert.equal((await get('/posts/' + late.id)).post.status, 'available');
    } finally {
      await late.deleteOne();
    }
  });

  it('keeps pickup and request details out of guest, unrelated, pending and banned views', async () => {
    for (const viewer of [null, users.other, users.pending, users.banned]) {
      assertPublic((await get('/posts/' + post.id, viewer)).post);
    }
  });

  it('keeps a removed post off the refreshed admin dashboard and public listings', async () => {
    const admin = await User.create({
      name: 'Moderator', email: 'moderator@example.com', role: 'admin', password: 'test-only-password'
    });
    const target = await FoodPost.create({
      donor: users.owner._id, title: 'Moderation fixture', description: 'Rice', foodType: 'Grains',
      quantity: '1 serving', expiryTime: new Date(Date.now() + 3600000), pickupLocation: pickup, isReported: true
    });
    const remove = user => fetch(baseUrl + '/admin/posts/' + target.id, {
      method: 'DELETE', headers: { Authorization: 'Bearer ' + generateToken(user._id) }
    });
    const ids = posts => posts.map(item => item._id);
    try {
      assert.equal((await remove(users.owner)).status, 403);
      const before = await get('/admin/stats', admin);
      assert.ok(ids((await get('/admin/posts', admin)).posts).includes(target.id));
      assert.equal((await remove(admin)).status, 200);
      assert.equal((await remove(admin)).status, 200);
      const list = await get('/admin/posts?limit=1', admin);
      assert.equal(list.total, 1);
      assert.deepEqual(ids(list.posts), [post.id]);
      const after = await get('/admin/stats', admin);
      assert.equal(after.stats.posts.active, before.stats.posts.active - 1);
      assert.equal(after.stats.posts.total, before.stats.posts.total - 1);
      assert.equal(after.stats.reported.posts, before.stats.reported.posts - 1);
      assert.ok(!ids(after.recentActivity.posts).includes(target.id));
      assert.equal((await get('/admin/reported', admin)).reported.posts.length, 0);
      for (const path of ['/posts', '/posts/search?q=Moderation', '/posts?latitude=28&longitude=77']) {
        assert.ok(!ids((await get(path)).posts).includes(target.id));
      }
      await get('/posts/' + target.id, null, 404);
      assert.equal((await FoodPost.findById(target.id)).isRemoved, true);
    } finally {
      await target.deleteOne();
    }
  });

  it('shows pickup to an accepted requester and reserves the request list for the owner', async () => {
    for (const viewer of [users.owner, users.accepted]) {
      const detail = (await get('/posts/' + post.id, viewer)).post;
      assert.equal(detail.donor.phone, users.owner.phone);
      assert.equal(detail.address.fullAddress, address.fullAddress);
      assert.deepEqual(detail.pickupLocation.coordinates, pickup.coordinates);
      if (viewer === users.owner) assert.equal(detail.activeRequests.length, 3);
      else assert.equal(Object.hasOwn(detail, 'activeRequests'), false);
    }
  });

  it('restricts contact in request lists and keeps received-history listings public', async () => {
    const sent = async (viewer) => (await get('/requests/sent', viewer)).requests[0];
    const pending = await sent(users.pending);
    assert.equal(pending.donor.phone, undefined);
    assert.equal(pending.post.address, undefined);
    const accepted = await sent(users.accepted);
    assert.equal(accepted.donor.phone, users.owner.phone);
    assert.equal(accepted.post.address.fullAddress, address.fullAddress);
    const received = (await get('/requests/received', users.owner)).requests;
    assert.equal(received.find(r => r.status === 'pending').requester.phone, undefined);
    assert.equal(received.find(r => r.status === 'accepted').requester.phone, users.accepted.phone);
    assertPublic((await get('/users/received', users.accepted)).posts[0]);
  });

  it('returns public profile and review fields without private account or request data', async () => {
    const { user, reviews } = await get('/users/' + users.owner.id);
    assert.equal(user.name, 'owner');
    assert.equal(user.stats.totalPosts, 1);
    for (const field of ['address', 'phone', 'email', 'location', 'role', 'password']) {
      assert.equal(Object.hasOwn(user, field), false, field);
    }
    const listed = await get('/reviews/user/' + users.owner.id);
    for (const review of [reviews[0], listed.reviews[0]]) {
      assert.equal(review.comment, 'Good pickup');
      assert.equal(Object.hasOwn(review, 'request'), false);
    }
  });

  it('creates an owner post with the map address but broadcasts only public fields', async () => {
    const response = await fetch(baseUrl + '/posts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + generateToken(users.owner._id) },
      body: JSON.stringify({
        title: 'Second listing', description: 'Food', foodType: 'Other', quantity: '1 box',
        totalQuantity: 1, quantityUnit: 'box', servingsPerUnit: 1,
        expiryTime: new Date(Date.now() + 3600000), pickupLocation: { ...pickup, address: address.fullAddress }
      })
    });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).post.address.fullAddress, address.fullAddress);
    assertPublic(broadcast);
  });

  it('revokes pickup access when an accepted request is cancelled', async () => {
    await Request.updateOne({ post: post._id, requester: users.accepted._id }, { status: 'cancelled' });
    assertPublic((await get('/posts/' + post.id, users.accepted)).post);
    const { requests } = await get('/requests/sent', users.accepted);
    assert.equal(requests[0].post.address, undefined);
  });
});
