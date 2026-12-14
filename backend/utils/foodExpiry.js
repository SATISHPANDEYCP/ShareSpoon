const openStatuses = ['available', 'requested', 'reserved'];

export function effectivePostStatus(post, now = new Date()) {
  if (openStatuses.includes(post.status) && !(post.expiryTime > now)) return 'expired';
  return post.status;
}

export function postStatusExpression(now) {
  return { $cond: [
    { $and: [{ $in: ['$status', openStatuses] }, { $lte: ['$expiryTime', now] }] },
    'expired', '$status'
  ] };
}

export function postStatusFilter(status, now = new Date()) {
  if (openStatuses.includes(status)) return { status, expiryTime: { $gt: now } };
  if (status === 'expired') {
    return { $or: [
      { status: 'expired' },
      { status: { $in: openStatuses }, expiryTime: { $not: { $gt: now } } }
    ] };
  }
  return { status };
}
