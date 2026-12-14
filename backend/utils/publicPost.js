import { effectivePostStatus } from './foodExpiry.js';

// Shared by the feed, search, post detail and the new-post broadcast.
export const publicFoodPost = (post) => {
  const donor = post.donor;
  const summary = {
    _id: post._id,
    title: post.title,
    description: post.description,
    foodType: post.foodType,
    dietaryType: post.dietaryType,
    quantity: post.quantity,
    totalQuantity: post.totalQuantity,
    availableQuantity: post.availableQuantity,
    quantityUnit: post.quantityUnit,
    servingsPerUnit: post.servingsPerUnit,
    expiryTime: post.expiryTime,
    pickupTimeStart: post.pickupTimeStart,
    pickupTimeEnd: post.pickupTimeEnd,
    status: effectivePostStatus(post),
    hygieneChecklist: post.hygieneChecklist,
    allergenInfo: post.allergenInfo,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    images: (post.images || []).map(({ url }) => ({ url })),
    donor: donor && {
      _id: donor._id,
      name: donor.name,
      avatar: donor.avatar,
      rating: donor.rating,
      totalReviews: donor.totalReviews
    }
  };
  if (Number.isFinite(post.distance)) {
    summary.distanceKm = Math.ceil(post.distance / 1000);
  }
  return summary;
};
