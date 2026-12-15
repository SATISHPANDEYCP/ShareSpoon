import { applyPostQuantityDefaults } from '../utils/postQuantity.js';
import { RequestActionError } from '../services/requestTransactions.js';
import FoodPost from '../models/FoodPost.js';
import Request from '../models/Request.js';
import { publicFoodPost } from '../utils/publicPost.js';
import { postStatusFilter } from '../utils/foodExpiry.js';
import { uploadMultipleToCloudinary, deleteFromCloudinary } from '../utils/cloudinaryUtils.js';

const DONATE_POSTS_FOLDER = 'sharespoon/donate-posts';
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @desc    Create a new food post
 * @route   POST /api/posts
 * @access  Private
 */
export const createPost = async (req, res) => {
  try {
    const {
      title,
      description,
      foodType,
      dietaryType,
      quantity,
      totalQuantity,
      quantityUnit,
      servingsPerUnit,
      expiryTime,
      pickupTimeStart,
      pickupTimeEnd,
      pickupLocation,
      address,
      hygieneChecklist,
      allergenInfo
    } = req.body;

    const parsedPickupLocation = typeof pickupLocation === 'string'
      ? JSON.parse(pickupLocation)
      : pickupLocation;
    const pickupAddress = address || parsedPickupLocation?.address;

    const parsedHygieneChecklist = typeof hygieneChecklist === 'string'
      ? JSON.parse(hygieneChecklist)
      : hygieneChecklist;

    const parsedTotalQuantity = Number(totalQuantity);
    const normalizedTotalQuantity = Number.isFinite(parsedTotalQuantity) && parsedTotalQuantity > 0
      ? Math.floor(parsedTotalQuantity)
      : 1;
    const parsedServingsPerUnit = Number(servingsPerUnit);
    const normalizedServingsPerUnit = Number.isFinite(parsedServingsPerUnit) && parsedServingsPerUnit > 0
      ? Math.floor(parsedServingsPerUnit)
      : 1;
    const normalizedQuantityUnit = (quantityUnit || 'servings').trim();
    const normalizedQuantityText = quantity || `${normalizedTotalQuantity} ${normalizedQuantityUnit}`;

    // Handle image uploads
    let images = [];
    if (req.files && req.files.length > 0) {
      const uploadResults = await uploadMultipleToCloudinary(
        req.files,
        DONATE_POSTS_FOLDER
      );
      images = uploadResults.map(result => ({
        url: result.url,
        publicId: result.publicId
      }));
    }

    // Create post
    const post = await FoodPost.create({
      donor: req.user.id,
      title,
      description,
      foodType,
      dietaryType,
      quantity: normalizedQuantityText,
      totalQuantity: normalizedTotalQuantity,
      availableQuantity: normalizedTotalQuantity,
      quantityUnit: normalizedQuantityUnit,
      servingsPerUnit: normalizedServingsPerUnit,
      expiryTime,
      pickupTimeStart,
      pickupTimeEnd,
      images,
      pickupLocation: parsedPickupLocation,
      address: typeof pickupAddress === 'string' ? { fullAddress: pickupAddress } : pickupAddress,
      hygieneChecklist: parsedHygieneChecklist,
      allergenInfo
    });

    // Populate donor info
    await post.populate('donor', 'name avatar rating');

    // Emit socket event for new post
    const io = req.app.get('io');
    io.emit('newPost', publicFoodPost(post));

    res.status(201).json({
      success: true,
      message: 'Food post created successfully',
      post
    });
  } catch (error) {
    console.error('Create post error:', error);
    res.status(500).json({
      success: false,
      message: 'Error creating food post',
      error: error.message
    });
  }
};

/**
 * @desc    Get all food posts with filters
 * @route   GET /api/posts
 * @access  Public
 */
export const getPosts = async (req, res) => {
  try {
    const {
      status,
      foodType,
      dietaryType,
      q,
      longitude,
      latitude,
      radius = 10,
      page = 1,
      limit = 10
    } = req.query;

    // Build query
    const query = { isRemoved: false, ...postStatusFilter(status || 'available') };

    if (foodType) {
      query.foodType = foodType;
    }

    if (dietaryType) {
      query.dietaryType = dietaryType;
    }

    const searchTerm = typeof q === 'string' ? q.trim() : '';
    if (searchTerm) {
      const safeSearchTerm = escapeRegex(searchTerm);
      query.$and = [{ $or: [
        { title: { $regex: safeSearchTerm, $options: 'i' } },
        { description: { $regex: safeSearchTerm, $options: 'i' } },
        { foodType: { $regex: safeSearchTerm, $options: 'i' } }
      ] }];
    }

    // Pagination
    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    let posts;
    let total;

    // Location-based search using aggregation
    if (longitude && latitude) {
      const lng = parseFloat(longitude);
      const lat = parseFloat(latitude);
      const maxDistance = radius * 1000; // Convert km to meters

      // Use aggregation with $geoNear for location-based sorting
      const aggregation = [
        {
          $geoNear: {
            near: {
              type: 'Point',
              coordinates: [lng, lat]
            },
            distanceField: 'distance',
            maxDistance: maxDistance,
            spherical: true,
            query: query
          }
        },
        {
          $lookup: {
            from: 'users',
            localField: 'donor',
            foreignField: '_id',
            as: 'donor'
          }
        },
        {
          $unwind: '$donor'
        },
        {
          $project: {
            title: 1,
            description: 1,
            foodType: 1,
            dietaryType: 1,
            quantity: 1,
            totalQuantity: 1,
            availableQuantity: 1,
            quantityUnit: 1,
            servingsPerUnit: 1,
            expiryTime: 1,
            pickupTimeStart: 1,
            pickupTimeEnd: 1,
            'images.url': 1,
            status: 1,
            hygieneChecklist: 1,
            allergenInfo: 1,
            createdAt: 1,
            updatedAt: 1,
            distance: 1,
            'donor._id': 1,
            'donor.name': 1,
            'donor.avatar': 1,
            'donor.rating': 1,
            'donor.totalReviews': 1
          }
        },
        { $sort: { distance: 1 } },
        { $skip: skip },
        { $limit: limitNum }
      ];

      posts = await FoodPost.aggregate(aggregation);

      // Count total without pagination for location-based query
      const countAggregation = [
        {
          $geoNear: {
            near: {
              type: 'Point',
              coordinates: [lng, lat]
            },
            distanceField: 'distance',
            maxDistance: maxDistance,
            spherical: true,
            query: query
          }
        },
        { $count: 'total' }
      ];

      const countResult = await FoodPost.aggregate(countAggregation);
      total = countResult.length > 0 ? countResult[0].total : 0;
    } else {
      // Regular query without location
      posts = await FoodPost.find(query)
        .populate('donor', 'name avatar rating totalReviews')
        .sort('-createdAt')
        .skip(skip)
        .limit(limitNum);

      total = await FoodPost.countDocuments(query);
    }

    res.status(200).json({
      success: true,
      count: posts.length,
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
      posts: posts.map(publicFoodPost)
    });
  } catch (error) {
    console.error('Get posts error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching food posts',
      error: error.message
    });
  }
};

/**
 * @desc    Get single food post by ID
 * @route   GET /api/posts/:id
 * @access  Public
 */
export const getPostById = async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const post = await FoodPost.findOneAndUpdate(
      { _id: req.params.id, isRemoved: { $ne: true } },
      { $inc: { views: 1 } },
      { new: true }
    ).populate('donor', 'name avatar rating totalReviews phone email');

    if (!post) {
      return res.status(404).json({
        success: false,
        message: 'Food post not found'
      });
    }

    const viewerId = req.user?.id;
    const isOwner = Boolean(viewerId && post.donor?.id === viewerId);
    const details = publicFoodPost(post);
    const canSeePickup = isOwner || (viewerId && await Request.exists({
      post: post._id, requester: viewerId, status: 'accepted'
    }));
    if (canSeePickup) {
      details.address = post.address;
      details.pickupLocation = post.pickupLocation;
      if (post.donor) {
        details.donor.phone = post.donor.phone;
        details.donor.email = post.donor.email;
      }
    }
    if (isOwner) {
      await post.populate({
        path: 'activeRequests',
        populate: { path: 'requester', select: 'name avatar rating' }
      });
      details.activeRequests = post.activeRequests;
      details.mediaCleaned = post.mediaCleaned;
    }

    res.status(200).json({
      success: true,
      post: details
    });
  } catch (error) {
    console.error('Get post by ID error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching food post',
      error: error.message
    });
  }
};

/**
 * @desc    Update food post
 * @route   PUT /api/posts/:id
 * @access  Private (Owner only)
 */
export const updatePost = async (req, res) => {
  try {
    const post = await FoodPost.db.transaction(async session => {
      const post = await FoodPost.findById(req.params.id).session(session);
      if (!post) throw new RequestActionError(404, 'Food post not found');
      if (post.donor.toString() !== req.user.id) {
        throw new RequestActionError(403, 'Not authorized to update this post');
      }

      applyPostQuantityDefaults(post);
      const committed = post.totalQuantity - post.availableQuantity;
      const total = req.body.totalQuantity === undefined ? post.totalQuantity : Number(req.body.totalQuantity);
      if (!Number.isSafeInteger(total) || total < 1 || total < committed) {
        throw new RequestActionError(400, 'Total quantity must be a positive whole number covering all allocated servings.');
      }
      const available = total - committed;
      if (req.body.availableQuantity !== undefined && Number(req.body.availableQuantity) !== available) {
        throw new RequestActionError(400, 'Available quantity is calculated from total quantity and existing allocations.');
      }
      if (req.body.quantityUnit !== undefined) {
        const unit = String(req.body.quantityUnit || '').trim();
        if (!/[A-Za-z]/.test(unit)) throw new RequestActionError(400, 'Quantity unit must contain letters.');
        post.quantityUnit = unit;
      }
      if (req.body.expiryTime !== undefined && !(new Date(req.body.expiryTime) > new Date())) {
        throw new RequestActionError(400, 'Expiry time must be in the future.');
      }

      const editable = ['title', 'description', 'foodType', 'dietaryType', 'servingsPerUnit',
        'expiryTime', 'pickupTimeStart', 'pickupTimeEnd', 'allergenInfo', 'status'];
      for (const field of editable) {
        if (req.body[field] !== undefined) post[field] = req.body[field];
      }
      if (req.body.servingsPerUnit !== undefined) post.servingsPerUnit = Math.floor(Number(req.body.servingsPerUnit));
      post.totalQuantity = total;
      post.availableQuantity = available;
      post.quantity = `${available}/${total} ${post.quantityUnit} available`;
      if (['available', 'reserved', 'requested'].includes(post.status)) {
        if (!available) post.status = 'reserved';
        else if (post.status === 'reserved') post.status = 'available';
      }

      return post.save({ session });
    });

    return res.status(200).json({ success: true, message: 'Post updated successfully', post });
  } catch (error) {
    if (error instanceof RequestActionError || error.name === 'ValidationError') {
      return res.status(error.status || 400).json({ success: false, message: error.message });
    }
    console.error('Update post error:', error);
    return res.status(500).json({ success: false, message: 'Error updating food post' });
  }
};

/**
 * @desc    Delete food post
 * @route   DELETE /api/posts/:id
 * @access  Private (Owner only)
 */
export const deletePost = async (req, res) => {
  try {
    const post = await FoodPost.findById(req.params.id);

    if (!post) {
      return res.status(404).json({
        success: false,
        message: 'Food post not found'
      });
    }

    // Check ownership
    if (post.donor.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to delete this post'
      });
    }

    // Delete images from Cloudinary
    if (post.images && post.images.length > 0) {
      for (const image of post.images) {
        if (image.publicId) {
          await deleteFromCloudinary(image.publicId);
        }
      }
    }

    await post.deleteOne();

    res.status(200).json({
      success: true,
      message: 'Post deleted successfully'
    });
  } catch (error) {
    console.error('Delete post error:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting food post',
      error: error.message
    });
  }
};

/**
 * @desc    Get user's own posts
 * @route   GET /api/posts/my/posts
 * @access  Private
 */
export const getMyPosts = async (req, res) => {
  try {
    const posts = await FoodPost.find({ donor: req.user.id })
      .populate('receiver', 'name avatar')
      .sort('-createdAt');

    res.status(200).json({
      success: true,
      count: posts.length,
      posts
    });
  } catch (error) {
    console.error('Get my posts error:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching your posts',
      error: error.message
    });
  }
};

/**
 * @desc    Mark post as expired
 * @route   PUT /api/posts/:id/expire
 * @access  Private (Owner only)
 */
export const expirePost = async (req, res) => {
  try {
    const post = await FoodPost.findById(req.params.id);

    if (!post) {
      return res.status(404).json({
        success: false,
        message: 'Food post not found'
      });
    }

    // Check ownership
    if (post.donor.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to expire this post'
      });
    }

    post.status = 'expired';
    post.expiredAt = new Date();
    post.mediaCleaned = false;
    post.mediaCleanedAt = null;
    await post.save();

    res.status(200).json({
      success: true,
      message: 'Post marked as expired',
      post
    });
  } catch (error) {
    console.error('Expire post error:', error);
    res.status(500).json({
      success: false,
      message: 'Error expiring post',
      error: error.message
    });
  }
};

/**
 * @desc    Revert expired post back to active state
 * @route   PUT /api/posts/:id/unexpire
 * @access  Private (Owner only)
 */
export const unexpirePost = async (req, res) => {
  try {
    const post = await FoodPost.findById(req.params.id);

    if (!post) {
      return res.status(404).json({
        success: false,
        message: 'Food post not found'
      });
    }

    if (post.donor.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to revert this post'
      });
    }

    if (post.isExpired()) {
      return res.status(400).json({ success: false, message: 'Set a future expiry time before restoring this post.' });
    }

    if (post.status !== 'expired') {
      return res.status(400).json({
        success: false,
        message: 'Only expired posts can be reverted'
      });
    }

    if (post.mediaCleaned) {
      return res.status(400).json({
        success: false,
        message: 'This expired post cannot be reverted because its media has already been cleaned up'
      });
    }

    const availableFromField = Number(post.availableQuantity);
    const fallbackAvailable = Number((post.quantity || '').match(/\d+/)?.[0] || 0);
    const availableQuantity = Number.isFinite(availableFromField) ? availableFromField : fallbackAvailable;

    post.status = availableQuantity > 0 ? 'available' : 'reserved';
    post.expiredAt = null;
    await post.save();

    res.status(200).json({
      success: true,
      message: 'Post restored successfully',
      post
    });
  } catch (error) {
    console.error('Unexpire post error:', error);
    res.status(500).json({
      success: false,
      message: 'Error restoring post',
      error: error.message
    });
  }
};

/**
 * @desc    Search posts by keyword
 * @route   GET /api/posts/search
 * @access  Public
 */
export const searchPosts = async (req, res) => {
  try {
    const { q, page = 1, limit = 10 } = req.query;

    if (!q) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a search query'
      });
    }

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);
    const skip = (pageNum - 1) * limitNum;

    // Search in title and description
    const query = {
      $or: [
        { title: { $regex: q, $options: 'i' } },
        { description: { $regex: q, $options: 'i' } }
      ],
      ...postStatusFilter('available'),
      isRemoved: false
    };
    const posts = await FoodPost.find(query)
      .populate('donor', 'name avatar rating')
      .sort('-createdAt')
      .skip(skip)
      .limit(limitNum);

    const total = await FoodPost.countDocuments(query);

    res.status(200).json({
      success: true,
      count: posts.length,
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
      posts: posts.map(publicFoodPost)
    });
  } catch (error) {
    console.error('Search posts error:', error);
    res.status(500).json({
      success: false,
      message: 'Error searching posts',
      error: error.message
    });
  }
};
