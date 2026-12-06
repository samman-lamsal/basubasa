import { useQuery } from '@tanstack/react-query';
import { get } from '../api/client';
import { useAuth } from '../auth/AuthContext';

/** Feature availability comes from the real API, never from assumptions:
 *  - moderator: GET /moderation/reports returns 403 for non-moderators (enforced server-side; this only hides the nav). */
export function useCapabilities() {
  const { account } = useAuth();
  const id = account?.id;
  const moderator = useQuery({
    queryKey: ['cap', 'moderator', id], enabled: !!id && account?.accountType === 'normal', staleTime: Infinity, retry: false,
    queryFn: async () => { try { await get('/moderation/reports?limit=1'); return true; } catch { return false; } },
  });
  return { moderator: moderator.data === true };
}
