import { useEffect, useState } from 'react';

export default function useFoodExpired(post) {
  const deadline = Date.parse(post?.expiryTime);
  const [elapsedDeadline, setElapsedDeadline] = useState(null);

  useEffect(() => {
    if (!Number.isFinite(deadline)) return;
    let timer;
    const check = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) setElapsedDeadline(deadline);
      else timer = setTimeout(check, Math.min(remaining, 2147483647));
    };
    check();
    return () => clearTimeout(timer);
  }, [deadline]);

  return Boolean(post) && (post.status === 'expired' || !Number.isFinite(deadline) ||
    elapsedDeadline === deadline || deadline <= Date.now());
}
