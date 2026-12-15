export const applyPostQuantityDefaults = (post) => {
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
