import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { FiMapPin, FiClock, FiUser, FiStar } from 'react-icons/fi';
import { getTimeUntilExpiry } from '../utils/dateUtils';
import useAuthStore from '../store/authStore';
import { normalizeQuantityUnit } from '../utils/validation';
import useFoodExpired from '../hooks/useFoodExpired';

/**
 * FoodCard Component
 * Displays a food post card with image, details, and actions
 */
const FoodCard = ({ post, onRequestFood }) => {
  const { user } = useAuthStore();
  const [slide, setSlide] = useState({ current: 0, previous: null });
  const photos = (post.images || []).filter(photo => photo?.url);
  const photoCount = photos.length;
  const currentPhoto = slide.current < photoCount ? slide.current : 0;
  useEffect(() => {
    if (photoCount < 2) return;

    const timer = setTimeout(() => {
      setSlide({ previous: currentPhoto, current: (currentPhoto + 1) % photoCount });
    }, 4000);
    return () => clearTimeout(timer);
  }, [photoCount, currentPhoto]);

  const expired = useFoodExpired(post);
  const status = expired && ['available', 'reserved', 'requested'].includes(post.status) ? 'expired' : post.status;

  const parsedQuantityFromText = Number((post?.quantity || '').match(/\d+/)?.[0] || 0);
  const totalQuantity = typeof post?.totalQuantity === 'number' ? post.totalQuantity : parsedQuantityFromText;
  const availableQuantity = typeof post?.availableQuantity === 'number' ? post.availableQuantity : totalQuantity;
  const quantityUnit = normalizeQuantityUnit(post?.quantityUnit || 'servings');
  const servingsPerUnit = typeof post?.servingsPerUnit === 'number' ? post.servingsPerUnit : null;
  const hasStock = Number.isFinite(availableQuantity) ? availableQuantity > 0 : post.status === 'available';
  const donorRating = Number(post?.donor?.rating);
  const donorTotalReviews = Number(post?.donor?.totalReviews || 0);
  const showDonorRating = Number.isFinite(donorRating) && donorRating > 0 && donorTotalReviews > 0;

  const getStockBadgeClass = () => {
    if (!Number.isFinite(totalQuantity) || totalQuantity <= 0 || !Number.isFinite(availableQuantity)) {
      return 'bg-black/70 text-white';
    }

    const ratio = availableQuantity / totalQuantity;
    if (ratio > 0.5) return 'bg-green-600/90 text-white';
    if (ratio >= 0.2) return 'bg-yellow-500/90 text-white';
    return 'bg-red-600/90 text-white';
  };

  // Get status badge color
  const getStatusColor = (status) => {
    switch (status) {
      case 'available':
        return 'badge-success';
      case 'requested':
        return 'badge-warning';
      case 'reserved':
        return 'badge-info';
      case 'completed':
        return 'badge-success';
      case 'expired':
        return 'badge-danger';
      default:
        return 'badge';
    }
  };

  return (
    <div className="card overflow-hidden">
      {/* Image */}
      <Link to={`/post/${post._id}`}>
        <div className="relative h-48 overflow-hidden">
          {photoCount === 0 && (
            <img src="https://via.placeholder.com/400x300" alt={post.title} className="h-full w-full object-cover" />
          )}
          {photos.map((photo, index) => {
            const active = index === currentPhoto;
            let slideClass = 'hidden';
            if (active) slideClass = slide.previous === null ? '' : 'food-photo-enter';
            else if (index === slide.previous) slideClass = 'food-photo-exit';
            return (
              <img
                key={photo.url + index}
                src={photo.url}
                alt={active ? post.title : ''}
                className={`absolute inset-0 h-full w-full object-cover ${slideClass}`}
              />
            );
          })}
          {/* Status Badge */}
          <div className="absolute top-2 right-2">
            <span className={getStatusColor(status)}>
              {status}
            </span>
          </div>
          {/* Food Type Badge */}
          <div className="absolute top-2 left-2 flex flex-col items-start gap-1">
            <span className="badge bg-white text-gray-800 shadow-md">
              {post.foodType}
            </span>
            {post.dietaryType && (
              <span className={`badge shadow-md ${post.dietaryType === 'Veg' ? 'bg-green-600 text-white' : 'bg-red-600 text-white'}`}>
                {post.dietaryType}
              </span>
            )}
          </div>
          {Number.isFinite(totalQuantity) && Number.isFinite(availableQuantity) && (
            <div className="absolute bottom-2 left-2">
              <span className={`badge ${getStockBadgeClass()} shadow-md`}>
                {availableQuantity}/{totalQuantity} {quantityUnit} left
              </span>
            </div>
          )}
        </div>
      </Link>
      {photoCount > 1 && (
        <div className="flex justify-center pt-1" role="group" aria-label="Listing photos">
          {photos.map((photo, index) => (
            <button
              key={photo.url + index}
              type="button"
              aria-label={`Show photo ${index + 1} of ${photoCount}`}
              aria-current={index === currentPhoto ? 'true' : undefined}
              onClick={() => {
                if (index !== currentPhoto) setSlide({ previous: currentPhoto, current: index });
              }}
              className="grid h-6 w-6 place-items-center rounded-full focus-visible:outline-primary-600"
            >
              <span className={`rounded-full ${index === currentPhoto ? 'h-2.5 w-2.5 bg-primary-600 dark:bg-primary-400' : 'h-2 w-2 bg-gray-400'}`} />
            </button>
          ))}
        </div>
      )}

      {/* Content */}
      <div className="p-4">
        {/* Title */}
        <Link to={`/post/${post._id}`}>
          <h3 className="text-lg font-semibold text-gray-900 dark:text-white hover:text-primary-600 dark:hover:text-primary-400 line-clamp-2 mb-2">
            {post.title}
          </h3>
        </Link>

        {/* Description */}
        <p className="text-gray-600 dark:text-gray-400 text-sm line-clamp-2 mb-3">
          {post.description}
        </p>

        {/* Info Grid */}
        <div className="space-y-2 mb-4">
          {/* Donor */}
          <div className="flex items-center space-x-2 text-sm text-gray-600 dark:text-gray-400">
            <FiUser className="w-4 h-4" />
            <Link
              to={`/user/${post.donor?._id}`}
              className="hover:text-primary-600"
            >
              {post.donor?.name}
            </Link>
            {showDonorRating && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200 text-xs font-medium">
                <FiStar className="w-3.5 h-3.5" />
                {donorRating.toFixed(1)} ({donorTotalReviews})
              </span>
            )}
            {!showDonorRating && (
              <span className="text-xs text-gray-500 dark:text-gray-400">No ratings yet</span>
            )}
          </div>

          {/* Location */}
          {Number.isFinite(post.distanceKm) && (
            <div className="flex items-center space-x-2 text-sm text-gray-600 dark:text-gray-400">
              <FiMapPin className="w-4 h-4" />
              <span>Within {Math.max(1, post.distanceKm)} km</span>
            </div>
          )}

          {/* Expiry Time */}
          <div className="flex items-center space-x-2 text-sm text-gray-600 dark:text-gray-400">
            <FiClock className="w-4 h-4" />
            <span>{expired ? 'Expired' : `Expires ${getTimeUntilExpiry(post.expiryTime)}`}</span>
          </div>

          {/* Quantity */}
          <div className="text-sm text-gray-600 dark:text-gray-400">
            <span className="font-medium">Quantity:</span>{' '}
            {Number.isFinite(totalQuantity) ? `${totalQuantity} ${quantityUnit}` : post.quantity}
          </div>
          {Number.isFinite(servingsPerUnit) && (
            <div className="text-xs text-gray-500 dark:text-gray-400">
              1 {quantityUnit} ~= {servingsPerUnit} servings
            </div>
          )}
        </div>

        {/* Actions */}
        {status === 'available' && hasStock && user?._id !== post.donor?._id && (
          <button
            onClick={() => onRequestFood(post)}
            className="btn-primary w-full"
          >
            Request Food
          </button>
        )}

        {user?._id === post.donor?._id && (
          <Link to={`/post/${post._id}`} className="btn-secondary w-full block text-center">
            Manage Post
          </Link>
        )}

        {((status !== 'available') || !hasStock) && user?._id !== post.donor?._id && (
          <Link to={`/post/${post._id}`} className="btn-secondary w-full block text-center">
            View Details
          </Link>
        )}
      </div>
    </div>
  );
};

export default FoodCard;
