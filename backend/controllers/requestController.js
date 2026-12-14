import Request from '../models/Request.js';
import FoodPost from '../models/FoodPost.js';
import User from '../models/User.js';
import {
  sendNewRequestAlertEmail,
  sendPickupConfirmationOtpEmail,
  sendRequestAcceptedEmail,
  sendRequestRejectedEmail,
} from '../utils/emailUtils.js';

import {
  createPendingRequest,
  reserveFood,
  rejectPendingRequest,
  cancelFoodRequest,
  completePickup,
  RequestActionError
} from '../services/requestTransactions.js';

/**
 * @desc    Create a food request
 * @route   POST /api/requests/:postId
 * @access  Private
 */
export const createRequest = async (req, res) => {
  try {
    const { request, post } = await createPendingRequest(req.params.postId, req.user.id, req.body);

    // Populate request data
    await request.populate('requester', 'name avatar rating');
    await request.populate('post', 'title images quantity quantityUnit availableQuantity');

    // Send socket notification to donor
    const io = req.app.get('io');
    io.to(`user_${post.donor}`).emit('newRequest', {
      request,
      message: `${req.user.name} requested your food post`
    });

    // Send donor email notification without blocking API response
    try {
      const [donor, requester] = await Promise.all([
        User.findById(post.donor).select('name email'),
        User.findById(req.user.id).select('name')
      ]);

      if (donor?.email) {
        await sendNewRequestAlertEmail({
          to: donor.email,
          donorName: donor.name,
          requesterName: requester?.name || req.user.name,
          postTitle: post.title,
          requestId: request._id.toString(),
        });
      }
    } catch (emailError) {
      console.error('New request alert email error:', emailError.message);
    }

    res.status(201).json({
      success: true,
      message: 'Request sent successfully',
      request
    });
  } catch (error) {
    if (error instanceof RequestActionError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('Create request error:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating request',
      error: error.message
    });
  }
};

/**
 * @desc    Get all requests (donor's received requests)
 * @route   GET /api/requests/received
 * @access  Private
 */
export const getReceivedRequests = async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const requests = await Request.find({ donor: req.user.id })
      .populate('requester', 'name avatar rating phone')
      .populate('post', 'title images foodType quantity quantityUnit totalQuantity availableQuantity status expiryTime')
      .sort('-createdAt')
      .lean();
    for (const request of requests) {
      if (request.status !== 'accepted' && request.requester) {
        request.requester = { ...request.requester, phone: undefined };
      }
    }

    res.status(200).json({
      success: true,
      count: requests.length,
      requests
    });
  } catch (error) {
    console.error('Get received requests error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching received requests',
      error: error.message
    });
  }
};

/**
 * @desc    Get user's sent requests
 * @route   GET /api/requests/sent
 * @access  Private
 */
export const getSentRequests = async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const requests = await Request.find({ requester: req.user.id })
      .populate('donor', 'name avatar rating phone')
      .populate('post', 'title images foodType quantity quantityUnit totalQuantity availableQuantity address')
      .sort('-createdAt')
      .lean();
    for (const request of requests) {
      if (request.status === 'accepted') continue;
      if (request.donor) request.donor = { ...request.donor, phone: undefined };
      if (request.post) request.post = { ...request.post, address: undefined };
    }

    res.status(200).json({
      success: true,
      count: requests.length,
      requests
    });
  } catch (error) {
    console.error('Get sent requests error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching sent requests',
      error: error.message
    });
  }
};

/**
 * @desc    Accept a request
 * @route   PUT /api/requests/:id/accept
 * @access  Private (Donor only)
 */
export const acceptRequest = async (req, res) => {
  try {
    const { request, post, rejectedRequests } = await reserveFood(req.params.id, req.user.id, req.body);

    // Populate request data
    const requesterId = request.requester;
    await request.populate('requester', 'name avatar');
    await request.populate('post', 'title quantity quantityUnit availableQuantity');

    // Send socket notifications
    const io = req.app.get('io');
    
    // Notify accepted requester
    io.to(`user_${requesterId}`).emit('requestAccepted', {
      request,
      message: `Your request was accepted for ${request.approvedQuantity} ${post.quantityUnit}.`
    });

    // Send requester email notification without blocking API response
    try {
      const [requester, donor] = await Promise.all([
        User.findById(requesterId).select('name email'),
        User.findById(request.donor).select('name')
      ]);

      if (requester?.email) {
        await sendRequestAcceptedEmail({
          to: requester.email,
          requesterName: requester.name,
          donorName: donor?.name || req.user.name,
          postTitle: post.title,
          approvedQuantity: request.approvedQuantity,
          quantityUnit: post.quantityUnit,
        });
      }
    } catch (emailError) {
      console.error('Request accepted email error:', emailError.message);
    }

    // Notify rejected requesters
    rejectedRequests.forEach(req => {
      if (!req.requester) return;
      io.to(`user_${req.requester._id}`).emit('requestRejected', {
        request: req,
        message: 'Your request was not accepted'
      });
    });

    // Send rejection emails for auto-rejected requests without blocking response
    for (const rejectedRequest of rejectedRequests) {
      try {
        const [requester, donor] = await Promise.all([
          User.findById(rejectedRequest.requester?._id || rejectedRequest.requester).select('name email'),
          User.findById(request.donor).select('name')
        ]);

        if (requester?.email) {
          await sendRequestRejectedEmail({
            to: requester.email,
            requesterName: requester.name,
            donorName: donor?.name || req.user.name,
            postTitle: post.title,
            reason: rejectedRequest.responseMessage || 'No quantity left. Donor accepted other requests.',
          });
        }
      } catch (emailError) {
        console.error('Auto rejection email error:', emailError.message);
      }
    }

    res.status(200).json({
      success: true,
      message: 'Request accepted successfully',
      request
    });
  } catch (error) {
    if (error instanceof RequestActionError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('Accept request error:', error);
    res.status(500).json({
      success: false,
      message: 'Error accepting request',
      error: error.message
    });
  }
};

/**
 * @desc    Reject a request
 * @route   PUT /api/requests/:id/reject
 * @access  Private (Donor only)
 */
export const rejectRequest = async (req, res) => {
  try {
    const request = await rejectPendingRequest(req.params.id, req.user.id, req.body.responseMessage);

    // Populate request data
    const requesterId = request.requester;
    await request.populate('requester', 'name avatar');

    // Send socket notification
    const io = req.app.get('io');
    io.to(`user_${requesterId}`).emit('requestRejected', {
      request,
      message: 'Your request was not accepted'
    });

    // Send requester rejection email without blocking API response
    try {
      const [requester, donor, post] = await Promise.all([
        User.findById(requesterId).select('name email'),
        User.findById(request.donor).select('name'),
        FoodPost.findById(request.post).select('title')
      ]);

      if (requester?.email) {
        await sendRequestRejectedEmail({
          to: requester.email,
          requesterName: requester.name,
          donorName: donor?.name || req.user.name,
          postTitle: post?.title,
          reason: request.responseMessage,
        });
      }
    } catch (emailError) {
      console.error('Request rejected email error:', emailError.message);
    }

    res.status(200).json({
      success: true,
      message: 'Request rejected',
      request
    });
  } catch (error) {
    if (error instanceof RequestActionError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('Reject request error:', error);
    res.status(500).json({
      success: false,
      message: 'Error rejecting request',
      error: error.message
    });
  }
};

/**
 * @desc    Confirm pickup
 * @route   PUT /api/requests/:id/confirm
 * @access  Private (Donor or Requester)
 */
export const confirmPickup = async (req, res) => {
  try {
    const submittedOtp = String(req.body?.otp || '').trim();
    if (!submittedOtp) {
      const request = await Request.findById(req.params.id).select('+pickupConfirmationOtp +pickupConfirmationOtpExpiry');

      if (!request) {
        return res.status(404).json({
          success: false,
          message: 'Request not found'
        });
      }

      // Only donor can confirm pickup using requester's OTP.
      if (request.donor.toString() !== req.user.id) {
        return res.status(403).json({
          success: false,
          message: 'Only donor can confirm this pickup'
        });
      }

      // Check if request is accepted
      if (request.status !== 'accepted') {
        return res.status(400).json({
          success: false,
          message: 'This request must be accepted first'
        });
      }

      const otp = `${Math.floor(100000 + Math.random() * 900000)}`;
      request.pickupConfirmationOtp = otp;
      request.pickupConfirmationOtpExpiry = new Date(Date.now() + 10 * 60 * 1000);
      await request.save();

      try {
        const [requester, donor, post] = await Promise.all([
          User.findById(request.requester).select('name email'),
          User.findById(request.donor).select('name'),
          FoodPost.findById(request.post).select('title')
        ]);

        if (requester?.email) {
          await sendPickupConfirmationOtpEmail({
            to: requester.email,
            requesterName: requester.name,
            donorName: donor?.name,
            postTitle: post?.title,
            otp,
          });
        }
      } catch (emailError) {
        console.error('Pickup confirmation OTP email error:', emailError.message);
      }

      return res.status(200).json({
        success: true,
        requiresOtp: true,
        message: 'Pickup OTP sent to requester email. Enter OTP to confirm pickup.'
      });
    }

    const request = await completePickup(req.params.id, req.user.id, submittedOtp);

    // Send socket notification
    const io = req.app.get('io');
    const otherUserId = req.user.id === request.donor.toString() 
      ? request.requester 
      : request.donor;

    io.to(`user_${otherUserId}`).emit('pickupConfirmed', {
      request,
      message: 'Pickup has been confirmed!'
    });

    res.status(200).json({
      success: true,
      message: 'Pickup confirmed successfully',
      request
    });
  } catch (error) {
    if (error instanceof RequestActionError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('Confirm pickup error:', error);
    res.status(500).json({
      success: false,
      message: 'Error confirming pickup',
      error: error.message
    });
  }
};

/**
 * @desc    Cancel a request
 * @route   DELETE /api/requests/:id
 * @access  Private (Requester only)
 */
export const cancelRequest = async (req, res) => {
  try {
    const request = await cancelFoodRequest(req.params.id, req.user.id, req.body?.reason);

    // Send socket notification to donor
    const io = req.app.get('io');
    io.to(`user_${request.donor}`).emit('requestCancelled', {
      request,
      message: 'A request has been cancelled'
    });

    res.status(200).json({
      success: true,
      message: 'Request cancelled successfully'
    });
  } catch (error) {
    if (error instanceof RequestActionError) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    console.error('Cancel request error:', error);
    res.status(500).json({
      success: false,
      message: 'Error cancelling request',
      error: error.message
    });
  }
};
