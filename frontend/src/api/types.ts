// Shapes observed from the r11 backend source and verified against local staging (evidence/local-staging/).
export type AccountType = 'normal' | 'anonymous';

/** D30: /auth/me returns the caller's own public profile (normal accounts) or null (anonymous accounts). */
export interface OwnProfile { username: string; displayName: string | null; bio: string | null; avatarUrl: string | null; avatarMediaId: string | null; isPrivate: boolean }
export interface Account { id: string; accountType: AccountType; email: string; status: string; createdAt?: string; profile?: OwnProfile | null;
  /** D33: derived age eligibility from /auth/me (the date of birth itself is never sent to the client here). */
  ageStatus?: 'unknown' | 'eligible' | 'ineligible' }

export type Author =
  | { type: 'normal'; username?: string; displayName?: string | null; avatarUrl?: string | null }
  | { type: 'anonymous'; alias: string };

export interface Media { mediaId?: string | null; mediaUrl?: string | null; mediaRequiresAuth?: boolean; mediaTransport?: string | null }

export interface Post extends Media {
  id: string; content: string; createdAt: string; expiresAt: string | null;
  likes?: number; dislikes?: number; commentCount?: number;
  myReaction?: 'like' | 'dislike' | null; isSaved?: boolean; author: Author | null;
}

export interface Pagination { hasMore: boolean; nextCursor: string | null }
export interface FeedPage { order?: 'recent' | 'recommended'; posts: Post[]; pagination: Pagination }

export interface Profile {
  accountId: string; username: string; displayName: string | null; bio: string | null; isPrivate: boolean;
  avatarMediaId: string | null; avatarUrl: string | null; joinedAt: string;
  counts: { posts: number; followers: number; following: number };
}

export interface Comment {
  id: string; postId?: string; parentCommentId: string | null; content: string; createdAt: string; author: Author | null;
}

export interface Notification {
  id: string; type: string; postId: string | null; reelId: string | null; commentId: string | null;
  isRead: boolean; createdAt: string; actor: Author | null;
}

export interface PersonResult { username: string; displayName: string | null; bio: string | null; avatarUrl: string | null; followers: number; isFollowing: boolean }
export interface SearchPage { query: string; people: PersonResult[]; posts: Post[]; pagination: Pagination }

export interface FollowPerson { accountId?: string; username: string; displayName: string | null; avatarUrl?: string | null; createdAt?: string }

export interface Reel {
  id: string; caption: string; durationMs: number; width: number; height: number;
  video: Media & { mimeType?: string }; thumbnail: Media; author: Author | null;
  likes?: number; dislikes?: number; commentCount?: number; myReaction?: 'like' | 'dislike' | null; isSaved?: boolean;
}

export interface Session { id: string; createdAt: string; expiresAt: string }
export interface DataRequest { id: string; requestType: string; status: string; scopeDescription?: string | null; deadlineAt?: string; createdAt: string }
export interface Report { id: string; status: string; createdAt: string; reason?: string }
