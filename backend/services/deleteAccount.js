import User from '../models/User.js';
import FoodPost from '../models/FoodPost.js';
import Request from '../models/Request.js';
import Review from '../models/Review.js';
import PendingMediaDeletion from '../models/PendingMediaDeletion.js';
import { applyPostQuantityDefaults } from '../utils/postQuantity.js';
import { extractPublicIdFromCloudinaryUrl } from '../utils/cloudinaryUtils.js';
import { cleanupDeletedAccountMedia } from './mediaCleanupService.js';

export async function deleteAccount(userId, { protectAdmins = false } = {}) {
  const outcome = await User.db.transaction(async session => {
    const user = await User.findById(userId).session(session);
    if (!user) return { status: 404, message: 'User not found' };
    if (protectAdmins && user.role === 'admin') return { status: 400, message: 'Cannot delete admin users' };

    const donated = await FoodPost.find({ donor: userId }).select('images').session(session);
    const donatedIds = donated.map(post => post._id);
    const requests = await Request.find({
      $or: [{ requester: userId }, { donor: userId }, { post: { $in: donatedIds } }]
    }).select('post status approvedQuantity').session(session);
    const ids = requests.map(request => request._id);
    const deletedIds = new Set(ids.map(String));
    const released = new Map();
    for (const request of requests) {
      if (request.status === 'accepted') {
        const key = String(request.post);
        released.set(key, (released.get(key) || 0) + (request.approvedQuantity || 0));
      }
    }
    await Request.deleteMany({ _id: { $in: ids } }, { session });
    const affectedPosts = await FoodPost.find({
      donor: { $ne: user._id },
      $or: [{ _id: { $in: requests.map(request => request.post) } }, { receiver: user._id },
        { acceptedRequest: { $in: ids } }, { activeRequests: { $in: ids } }]
    }).session(session);
    for (const post of affectedPosts) {
      post.activeRequests = post.activeRequests.filter(id => !deletedIds.has(String(id)));
      if (deletedIds.has(String(post.acceptedRequest)) || user._id.equals(post.receiver)) {
        const remaining = await Request.findOne({ post: post._id, status: 'accepted' })
          .sort('-respondedAt').select('requester').session(session);
        post.acceptedRequest = remaining?._id ?? null;
        post.receiver = remaining?.requester ?? null;
      }
      const quantity = released.get(post.id) || 0;
      if (quantity) {
        applyPostQuantityDefaults(post);
        post.availableQuantity = Math.min(post.totalQuantity, post.availableQuantity + quantity);
        post.quantity = `${post.availableQuantity}/${post.totalQuantity} ${post.quantityUnit} available`;
      }
      if (['reserved', 'requested'].includes(post.status) && post.availableQuantity > 0 &&
          (quantity || !post.activeRequests.length)) post.status = 'available';
      await post.save({ session });
    }

    const reviews = { $or: [{ reviewer: userId }, { reviewee: userId },
      { post: { $in: donatedIds } }, { request: { $in: ids } }] };
    const reviewees = await Review.distinct('reviewee', reviews).session(session);
    await Review.deleteMany(reviews, { session });
    for (const id of reviewees) {
      if (user._id.equals(id)) continue;
      const stats = await Review.calculateAverageRating(id, session);
      await User.updateOne({ _id: id }, { $set: stats }, { session });
    }

    const media = new Set(donated.flatMap(post => post.images.map(image => image.publicId)).filter(Boolean));
    const avatar = user.avatarPublicId || extractPublicIdFromCloudinaryUrl(user.avatar);
    if (avatar && !avatar.includes('default-avatar')) media.add(avatar);
    for (const publicId of media) {
      await PendingMediaDeletion.updateOne({ _id: publicId }, { $setOnInsert: { _id: publicId } }, { upsert: true, session });
    }
    await FoodPost.deleteMany({ donor: user._id }, { session });
    await user.deleteOne({ session });
    return { status: 200, media: [...media] };
  });
  if (outcome.media?.length) {
    try {
      await cleanupDeletedAccountMedia(outcome.media);
    } catch (error) {
      // The committed queue entries remain available to the scheduled cleanup job.
      console.error('Unable to read pending account media:', error.message);
    }
  }
  return outcome;
}
