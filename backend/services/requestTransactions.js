import Request from '../models/Request.js';
import FoodPost from '../models/FoodPost.js';
import User from '../models/User.js';

export class RequestActionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function checkRequestable(post) {
  if (post.isExpired() || post.status === 'expired') {
    throw new RequestActionError(400, 'This food post has expired.');
  }
  if (post.isRemoved || ['completed', 'cancelled'].includes(post.status)) {
    throw new RequestActionError(400, 'This food post is no longer available');
  }
}

async function saveBeforeExpiry(post, session) {
  // Check MongoDB's clock on the final stock write, including transaction retries.
  post.$where = { $expr: { $gt: ['$expiryTime', '$$NOW'] } };
  try {
    await post.save({ session });
  } catch (error) {
    if (error.name === 'DocumentNotFoundError' || (error.name === 'VersionError' && post.isExpired())) {
      throw new RequestActionError(400, 'This food post has expired.');
    }
    throw error;
  }
}

const applyPostQuantityDefaults = (post) => {
  // Older posts store "5 servings" or "2/5 servings available" without numeric fields.
  const legacy = String(post.quantity || '').match(/(\d+)(?:\s*\/\s*(\d+))?/);
  const hasTotal = !post.$isDefault('totalQuantity') && Number.isFinite(post.totalQuantity);
  const hasAvailable = !post.$isDefault('availableQuantity') && Number.isFinite(post.availableQuantity);
  const total = hasTotal ? post.totalQuantity : Number(legacy?.[2] ?? legacy?.[1] ?? 1);
  const available = hasAvailable ? post.availableQuantity : Number(legacy?.[2] ? legacy[1] : total);
  post.totalQuantity = Math.max(1, Math.floor(total));
  post.availableQuantity = Math.min(post.totalQuantity, Math.max(0, Math.floor(available)));
  post.quantityUnit = post.quantityUnit || 'servings';
  post.quantity = `${post.totalQuantity} ${post.quantityUnit}`;
};

export const createPendingRequest = (postId, userId, { message, pickupTime, requestedQuantity }) =>
  Request.db.transaction(async (session) => {
    const normalizedRequestedQuantity = Number(requestedQuantity);

    if (!Number.isFinite(normalizedRequestedQuantity) || normalizedRequestedQuantity < 1) {
      throw new RequestActionError(400, 'Requested quantity must be at least 1');
    }

    // Check if post exists
    const post = await FoodPost.findById(postId).session(session);
    if (!post) {
      throw new RequestActionError(404, 'Food post not found');
    }

    checkRequestable(post);
    applyPostQuantityDefaults(post);

    if (post.availableQuantity < normalizedRequestedQuantity) {
      throw new RequestActionError(400, `Only ${post.availableQuantity} ${post.quantityUnit} available right now`);
    }

    // Check if user is the donor
    if (post.donor.toString() === userId) {
      throw new RequestActionError(400, 'You cannot request your own food post');
    }

    // Allow re-request only if previous attempt was rejected/cancelled.
    const existingRequest = await Request.findOne({
      post: postId,
      requester: userId
    }).session(session).select('+pickupConfirmationOtp +pickupConfirmationOtpExpiry');

    let request;
    if (existingRequest) {
      if (!['rejected', 'cancelled'].includes(existingRequest.status)) {
        throw new RequestActionError(400, 'You can request this post again only after rejected or cancelled status');
      }

      existingRequest.donor = post.donor;
      existingRequest.message = message;
      existingRequest.pickupTime = pickupTime;
      existingRequest.requestedQuantity = normalizedRequestedQuantity;
      existingRequest.approvedQuantity = undefined;
      existingRequest.status = 'pending';
      existingRequest.responseMessage = undefined;
      existingRequest.respondedAt = undefined;
      existingRequest.completedAt = undefined;
      existingRequest.pickupConfirmed = false;
      existingRequest.pickupConfirmationOtp = undefined;
      existingRequest.pickupConfirmationOtpExpiry = undefined;
      existingRequest.cancelledBy = undefined;
      existingRequest.cancellationReason = undefined;
      existingRequest.ratingReminderDueAt = undefined;
      existingRequest.ratingReminderSent = false;
      existingRequest.ratingReminderSentAt = undefined;

      request = await existingRequest.save();
    } else {
      // Create first request
      request = new Request({
        post: postId,
        requester: userId,
        donor: post.donor,
        message,
        pickupTime,
        requestedQuantity: normalizedRequestedQuantity
      });
      await request.save({ session });
    }

    // Add request to post's activeRequests
    if (!post.activeRequests.some((id) => id.toString() === request._id.toString())) {
      post.activeRequests.push(request._id);
    }
    post.status = post.availableQuantity > 0 ? 'available' : 'reserved';
    await saveBeforeExpiry(post, session);

    request.$session(null);
    return { request, post };
  });

export const reserveFood = (requestId, userId, { approvedQuantity: input, responseMessage }) =>
  Request.db.transaction(async (session) => {
    const approvedQuantityInput = Number(input);
    const request = await Request.findById(requestId).session(session);

    if (!request) {
      throw new RequestActionError(404, 'Request not found');
    }

    // Check if user is the donor
    if (request.donor.toString() !== userId) {
      throw new RequestActionError(403, 'Not authorized to accept this request');
    }

    // Check if request is pending
    if (request.status !== 'pending') {
      throw new RequestActionError(400, 'This request has already been processed');
    }

    // Update post
    const post = await FoodPost.findById(request.post).session(session);
    if (!post) throw new RequestActionError(404, 'Food post not found');
    checkRequestable(post);
    applyPostQuantityDefaults(post);

    const approvedQuantity = Number.isFinite(approvedQuantityInput)
      ? Math.floor(approvedQuantityInput)
      : Math.floor(request.requestedQuantity);

    if (approvedQuantity < 1) {
      throw new RequestActionError(400, 'Approved quantity must be at least 1');
    }

    if (approvedQuantity > request.requestedQuantity) {
      throw new RequestActionError(400, 'Approved quantity cannot exceed requested quantity');
    }

    if (approvedQuantity > post.availableQuantity) {
      throw new RequestActionError(400, `Only ${post.availableQuantity} ${post.quantityUnit} available to approve`);
    }

    request.status = 'accepted';
    request.responseMessage = responseMessage;
    request.approvedQuantity = approvedQuantity;
    await request.save({ session });

    post.availableQuantity -= approvedQuantity;
    post.acceptedRequest = request._id;
    post.receiver = request.requester;

    let rejectedRequests = [];
    if (post.availableQuantity === 0) {
      const pending = await Request.find({ post: post._id, status: 'pending' })
        .select('_id').session(session).lean();
      const ids = pending.map(item => item._id);
      if (ids.length) {
        await Request.updateMany({ _id: { $in: ids } }, {
          $set: { status: 'rejected', respondedAt: new Date(), responseMessage: 'No quantity left. Donor accepted other requests.' }
        }, { session });
        rejectedRequests = await Request.find({ _id: { $in: ids } })
          .session(session).populate('requester', 'name avatar').lean();
      }
      post.status = 'reserved';
    } else {
      post.status = 'available';
    }

    post.quantity = `${post.availableQuantity}/${post.totalQuantity} ${post.quantityUnit} available`;

    await saveBeforeExpiry(post, session);

    request.$session(null);
    return { request, post, rejectedRequests };
  });

export const rejectPendingRequest = (requestId, userId, responseMessage) =>
  Request.db.transaction(async (session) => {
    const request = await Request.findById(requestId).session(session);

    if (!request) {
      throw new RequestActionError(404, 'Request not found');
    }

    // Check if user is the donor
    if (request.donor.toString() !== userId) {
      throw new RequestActionError(403, 'Not authorized to reject this request');
    }

    // Check if request is pending
    if (request.status !== 'pending') {
      throw new RequestActionError(400, 'This request has already been processed');
    }

    // Update request
    request.status = 'rejected';
    request.responseMessage = responseMessage;
    await request.save({ session });

    // Update post - remove from activeRequests
    const post = await FoodPost.findById(request.post).session(session);
    if (!post) throw new RequestActionError(404, 'Food post not found');
    post.activeRequests = post.activeRequests.filter(
      reqId => reqId.toString() !== request._id.toString()
    );

    // If no more active requests, set status back to available
    if (post.status !== 'expired' && post.activeRequests.length === 0 && post.availableQuantity > 0) {
      post.status = 'available';
    }

    await post.save({ session });

    request.$session(null);
    return request;
  });

export const cancelFoodRequest = (requestId, userId, reason) =>
  Request.db.transaction(async (session) => {
    const request = await Request.findById(requestId).session(session);

    if (!request) {
      throw new RequestActionError(404, 'Request not found');
    }

    // Check if user is the requester
    if (request.requester.toString() !== userId) {
      throw new RequestActionError(403, 'Not authorized to cancel this request');
    }

    if (!['pending', 'accepted'].includes(request.status)) {
      throw new RequestActionError(400, 'This request is no longer open');
    }
    const wasAccepted = request.status === 'accepted';
    const approvedQuantity = request.approvedQuantity || 0;

    // Update request
    request.status = 'cancelled';
    request.cancelledBy = userId;
    request.cancellationReason = reason;
    await request.save({ session });

    // Update post
    const post = await FoodPost.findById(request.post).session(session);
    if (!post) throw new RequestActionError(404, 'Food post not found');
    applyPostQuantityDefaults(post);

    if (wasAccepted && approvedQuantity > 0) {
      post.availableQuantity = Math.min(post.totalQuantity, post.availableQuantity + approvedQuantity);
    }

    post.activeRequests = post.activeRequests.filter(
      reqId => reqId.toString() !== request._id.toString()
    );

    // If this was the accepted request, reset post status
    if (post.acceptedRequest && post.acceptedRequest.toString() === request._id.toString()) {
      post.acceptedRequest = null;
      post.receiver = null;
    }

    if (post.status !== 'expired') {
      if (post.availableQuantity > 0) post.status = 'available';
      else post.status = post.activeRequests.length === 0 ? 'completed' : 'reserved';
    }

    post.quantity = `${post.availableQuantity}/${post.totalQuantity} ${post.quantityUnit} available`;

    await post.save({ session });

    request.$session(null);
    return request;
  });

export const completePickup = (requestId, userId, submittedOtp) =>
  Request.db.transaction(async (session) => {
    const request = await Request.findById(requestId).session(session).select('+pickupConfirmationOtp +pickupConfirmationOtpExpiry');

    if (!request) {
      throw new RequestActionError(404, 'Request not found');
    }

    // Only donor can confirm pickup using requester's OTP.
    if (request.donor.toString() !== userId) {
      throw new RequestActionError(403, 'Only donor can confirm this pickup');
    }

    // Check if request is accepted
    if (request.status !== 'accepted') {
      throw new RequestActionError(400, 'This request must be accepted first');
    }

    // Step 2: verify OTP and complete pickup
    if (!request.pickupConfirmationOtp || !request.pickupConfirmationOtpExpiry) {
      throw new RequestActionError(400, 'OTP not generated. Please request OTP first.');
    }

    if (request.pickupConfirmationOtpExpiry < new Date()) {
      throw new RequestActionError(400, 'OTP has expired. Please request a new OTP.');
    }

    if (request.pickupConfirmationOtp !== submittedOtp) {
      throw new RequestActionError(400, 'Invalid OTP. Please try again.');
    }

    // Update request
    request.status = 'completed';
    request.pickupConfirmed = true;
    request.pickupConfirmationOtp = undefined;
    request.pickupConfirmationOtpExpiry = undefined;
    request.ratingReminderDueAt = new Date(Date.now() + 5 * 60 * 1000);
    request.ratingReminderSent = false;
    request.ratingReminderSentAt = null;
    await request.save({ session });

    // Update post
    const post = await FoodPost.findById(request.post).session(session);
    if (!post) throw new RequestActionError(404, 'Food post not found');
    applyPostQuantityDefaults(post);

    const openRequestsCount = await Request.countDocuments({
      post: request.post,
      status: { $in: ['pending', 'accepted'] }
    }).session(session);

    if (post.availableQuantity <= 0 && openRequestsCount === 0) {
      post.status = 'completed';
      post.pickupConfirmed = true;
      post.completedAt = new Date();
      post.mediaCleaned = false;
      post.mediaCleanedAt = null;
    } else {
      if (post.status !== 'expired') post.status = post.availableQuantity > 0 ? 'available' : 'reserved';
      post.pickupConfirmed = false;
      post.completedAt = null;
      post.mediaCleaned = false;
      post.mediaCleanedAt = null;
    }

    if (post.acceptedRequest && post.acceptedRequest.toString() === request._id.toString()) {
      post.acceptedRequest = null;
      post.receiver = null;
    }

    post.quantity = `${post.availableQuantity}/${post.totalQuantity} ${post.quantityUnit} available`;
    await post.save({ session });

    // Update user stats
    await User.findByIdAndUpdate(request.donor, {
      $inc: { foodDonated: 1 }
    }, { session });

    await User.findByIdAndUpdate(request.requester, {
      $inc: { foodReceived: 1 }
    }, { session });

    request.$session(null);
    return request;
  });
