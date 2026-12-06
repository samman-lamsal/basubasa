import { apiBlob, apiForm, del, get, patch, post, put } from './client';
import type { Account, Comment, DataRequest, FeedPage, FollowPerson, Notification, Pagination, Post, Profile, Reel, Report, SearchPage, Session } from './types';

const q = (o: Record<string, string | number | undefined | null>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  const t = s.toString(); return t ? `?${t}` : '';
};
const enc = encodeURIComponent;

export const auth = {
  login: (email: string, password: string) => post<{ account: Account; accessToken: string; refreshToken: string }>('/auth/login', { email, password }),
  register: (b: { accountType: 'normal' | 'anonymous'; email: string; password: string; dateOfBirth: string; acceptedTerms: true; termsVersion: string; username?: string; displayName?: string; turnstileToken?: string }) =>
    post<{ account: Account; verificationRequired: boolean }>('/auth/register', b),
  me: () => get<{ account: Account }>('/auth/me'),
  logout: (refreshToken: string) => post('/auth/logout', { refreshToken }, { noRetry: true }),
  logoutAll: () => post('/auth/logout-all'),
  verifyEmail: (token: string) => post('/auth/verify-email', { token }),
  resendVerification: (email: string) => post('/auth/resend-verification', { email }),
  forgotPassword: (email: string) => post('/auth/forgot-password', { email }),
  resetPassword: (token: string, newPassword: string) => post('/auth/reset-password', { token, newPassword }),
  changePassword: (currentPassword: string, newPassword: string) => post<{ reauthenticationRequired: boolean }>('/auth/change-password', { currentPassword, newPassword }),
  deactivate: (currentPassword: string) => post('/auth/deactivate-account', { currentPassword }),
  requestDeletion: (currentPassword: string) => post<{ deletionGracePeriodDays: number }>('/auth/request-deletion', { currentPassword }),
  cancelDeletion: (email: string, password: string) => post('/auth/cancel-deletion', { email, password }),
  reactivate: (email: string, password: string) => post('/auth/reactivate-account', { email, password }),
};

export const posts = {
  feed: (order: 'recent' | 'recommended', cursor?: string | null) => get<FeedPage>(`/posts${q({ order, cursor, limit: 20 })}`),
  following: (cursor?: string | null) => get<FeedPage>(`/posts/following${q({ cursor, limit: 20 })}`),
  one: (id: string) => get<{ post: Post }>(`/posts/${enc(id)}`),
  create: (b: { content: string; postingMode?: 'normal' | 'anonymous'; lifetime?: '24h' | '7d' | '30d' | 'forever'; mediaId?: string }, key: string) =>
    // First call: 201 {post}. Replay of the same key+payload: 200 {replayed:true, receipt:{status, resourceId}}.
    post<{ post?: Post; replayed?: boolean; receipt?: { status: string; resourceId: string } }>('/posts', b, { idempotent: key }),
  edit: (id: string, content: string) => patch(`/posts/${enc(id)}`, { content }),
  remove: (id: string) => del(`/posts/${enc(id)}`),
};

export const comments = {
  list: (postId: string, cursor?: string | null) => get<{ comments: Comment[]; pagination: Pagination }>(`/comments/${enc(postId)}${q({ cursor, limit: 30 })}`),
  // Comment V2 contract: authorMode is explicit and must match the account (anonymous accounts: 'anonymous').
  create: (postId: string, content: string, key: string, authorMode: 'normal' | 'anonymous', parentCommentId?: string | null) =>
    post<{ comment: Comment }>('/comments', { postId, content, authorMode, ...(parentCommentId ? { parentCommentId } : {}) }, { idempotent: key }),
  remove: (id: string) => del(`/comments/${enc(id)}`),
};

export const reactions = {
  set: (postId: string, reaction: 'like' | 'dislike') => post('/reactions', { postId, reaction }),
  clear: (postId: string) => del(`/reactions/${enc(postId)}`),
};

export const saved = {
  save: (postId: string) => post(`/saved/${enc(postId)}`),
  unsave: (postId: string) => del(`/saved/${enc(postId)}`),
  list: (cursor?: string | null) => get<FeedPage>(`/saved${q({ cursor, limit: 20 })}`),
};

export const profiles = {
  get: (username: string) => get<{ profile: Profile }>(`/profiles/${enc(username)}`),
  posts: (username: string, cursor?: string | null) => get<FeedPage & { profile: Partial<Profile> }>(`/profiles/${enc(username)}/posts${q({ cursor, limit: 20 })}`),
  updateMe: (b: { displayName?: string; bio?: string; avatarMediaId?: string | null }) => patch<{ profile: Partial<Profile> }>('/profiles/me', b),
};

export const follows = {
  follow: (accountId: string) => post<{ following: boolean; requested: boolean }>(`/follows/${enc(accountId)}`),
  unfollow: (accountId: string) => del<{ following: boolean; requested: boolean }>(`/follows/${enc(accountId)}`),
  status: (accountId: string) => get<{ following: boolean; requested?: boolean }>(`/follows/${enc(accountId)}/status`),
  followers: (accountId: string, cursor?: string | null) => get<{ followers: FollowPerson[]; pagination: Pagination }>(`/follows/${enc(accountId)}/followers${q({ cursor })}`),
  following: (accountId: string, cursor?: string | null) => get<{ following: FollowPerson[]; pagination: Pagination }>(`/follows/${enc(accountId)}/following${q({ cursor })}`),
  incoming: () => get<{ requests: FollowPerson[]; hasMore: boolean }>('/follows/requests/incoming'),
  outgoing: () => get<{ requests: FollowPerson[]; hasMore: boolean }>('/follows/requests/outgoing'),
  accept: (requesterId: string) => post(`/follows/requests/${enc(requesterId)}/accept`),
  decline: (requesterId: string) => del(`/follows/requests/${enc(requesterId)}`),
};

export const blocks = {
  block: (accountId: string) => post('/blocks', { accountId }),
  unblock: (accountId: string) => del('/blocks', { accountId }),
};

export const reports = {
  create: (target: { postId?: string; commentId?: string; reelId?: string; reelCommentId?: string }, reason: string, details?: string) =>
    post<{ report: Report }>('/reports', { ...target, reason, ...(details ? { details } : {}) }),
  mine: () => get<{ reports: Report[]; hasMore: boolean }>('/reports/mine'),
};

export const notifications = {
  list: (cursor?: string | null) => get<{ notifications: Notification[]; pagination: Pagination }>(`/notifications${q({ cursor, limit: 30 })}`),
  unread: () => get<{ unread: number | string }>('/notifications/unread-count'),
  read: (id: string) => patch(`/notifications/${enc(id)}/read`),
  readAll: () => patch('/notifications/read-all'),
};

export const search = (query: string, cursor?: string | null) => get<SearchPage>(`/search${q({ q: query, cursor, limit: 20 })}`);

export const reels = {
  feed: (cursor?: string | null) => get<{ reels: Reel[]; pagination: Pagination }>(`/reels${q({ cursor, limit: 10 })}`),
  react: (id: string, reaction: 'like' | 'dislike') => put(`/reels/${enc(id)}/reaction`, { reaction }),
  unreact: (id: string) => del(`/reels/${enc(id)}/reaction`),
  save: (id: string) => post(`/reels/${enc(id)}/save`),
  unsave: (id: string) => del(`/reels/${enc(id)}/save`),
};

export const settings = {
  privacy: () => get<{ isPrivate: boolean; privateModeAvailable: boolean }>('/account-settings/privacy'),
  setPrivate: (isPrivate: boolean) => patch('/account-settings/privacy', { isPrivate }),
  sessions: () => get<{ sessions: Session[]; hasMore: boolean }>('/account-settings/sessions'),
  revokeSession: (id: string) => del(`/account-settings/sessions/${enc(id)}`),
  age: () => get<{ hasDeclaredDob: boolean; dateOfBirth: string | null; isMinor: boolean; isAgeVerified: boolean }>('/account-settings/age'),
  setAge: (dateOfBirth: string) => patch<{ accountClosed?: boolean }>('/account-settings/age', { dateOfBirth }),
};

// Moderator console: existing /api/moderation routes (requireModerator / requireAdmin enforced server-side).
export interface ModTarget { type: 'post' | 'comment' | 'reel' | 'reel_comment'; id: string; content?: string | null; mediaUrl?: string | null; deleted?: boolean; authorAccountStatus?: string; author?: import('./types').Author | null }
export interface ModReport { id: string; reason: string; details: string | null; status: string; createdAt: string; reviewer: { username: string | null; role: string } | null; reviewedAt: string | null; resolutionNote: string | null; actionTaken: string | null; target: ModTarget | null }
export const moderation = {
  reports: (status: string, cursor?: string | null) => get<{ reports: ModReport[]; pagination: Pagination }>(`/moderation/reports${q({ status, cursor, limit: 20 })}`),
  claim: (id: string) => post(`/moderation/reports/${enc(id)}/claim`),
  dismiss: (id: string, note: string) => post(`/moderation/reports/${enc(id)}/dismiss`, { note }),
  resolve: (id: string, note: string) => post(`/moderation/reports/${enc(id)}/resolve`, { note }),
  removeContent: (id: string, note: string) => post(`/moderation/reports/${enc(id)}/remove-content`, { note }),
  suspend: (id: string, durationHours: number, note: string) => post(`/moderation/reports/${enc(id)}/suspend-account`, { durationHours, note }),
  restrict: (id: string, note: string) => post(`/moderation/reports/${enc(id)}/restrict-account`, { note }),
};

// Media review: /api/media-review (requireModerator). Approval is additionally gated server-side by
// BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW=1 and a completed unflagged AI scan; the UI never assumes success.
// AI-first moderation context (REVIEW ONLY queue enrichment): fields are absent/null when the server does not provide them.
export interface PendingMedia {
  id: string; storage_provider: string; media_type: 'image' | 'video'; purpose: string; mime_type: string; size_bytes: string | number; created_at: string;
  scan_status?: 'queued' | 'processing' | 'clear' | 'review' | 'blocked' | 'error' | null; scan_categories?: string[] | null; frames_scanned?: string | null;
  scan_model?: string | null; scanned_at?: string | null;
  auto_decision?: 'auto_publish' | 'human_review' | 'quarantine' | 'child_safety_escalation' | null; auto_severity?: 'none' | 'low' | 'medium' | 'high' | 'critical' | null;
  account_risk?: 'low' | 'elevated' | 'high' | null; auto_reasons?: string[] | null; decided_at?: string | null; quarantined?: boolean | null;
  account_status?: string | null; account_suspended_until?: string | null; account_created_at?: string | null; account_is_minor?: boolean | null; active_strikes?: number | null;
  post_id?: string | null; reel_id?: string | null; open_reports?: number | null;
}
export const mediaReview = {
  queue: () => get<{ media: PendingMedia[] }>('/media-review/queue?limit=50'),
  reported: () => get<{ media: PendingMedia[] }>('/media-review/queue?view=reported&limit=50'),
  decide: (id: string, decision: 'approve' | 'reject' | 'revoke', note?: string) => post(`/media-review/${enc(id)}/${decision}`, note ? { note } : {}),
  /** Moderator-only private preview (no-store). Refused by the server for quarantined and child-safety media. */
  preview: (id: string) => apiBlob(`/media-review/${enc(id)}/preview`),
};

export interface Decision { id: string; decisionType: string; legalBasis: string | null; explanation: string | null; contentType: string | null; automatedDetection: boolean; appealAvailable: boolean; appealDeadline: string | null; decidedAt: string | null; createdAt: string }

// In-app appeals (/api/appeals, SQL 98). One appeal per decision; a person decides; the result also appears as a decision.
export interface MyAppeal { id: string; decisionId: string; status: 'pending' | 'upheld' | 'rejected'; decisionNote: string | null; createdAt: string; decidedAt: string | null }
export interface QueuedAppeal {
  id: string; reason: string; createdAt: string; decisionId: string; decisionType: string; legalBasis: string | null; explanation: string | null;
  contentType: string | null; contentId: string | null; automatedDetection: boolean; decidedAt: string | null; youDecided: boolean; yourOwn: boolean;
}
export const appeals = {
  mine: () => get<{ appeals: MyAppeal[]; unavailable?: boolean }>('/appeals/mine'),
  submit: (decisionId: string, reason: string) => post<{ notice?: string }>('/appeals', { decisionId, reason }),
  queue: () => get<{ appeals: QueuedAppeal[]; unavailable?: boolean }>('/appeals/queue'),
  decide: (id: string, outcome: 'upheld' | 'rejected', note: string) => post<{ sameReviewer?: boolean }>(`/appeals/${enc(id)}/decide`, { outcome, note }),
};

export const privacy = {
  decisions: () => get<{ decisions: Decision[] }>('/privacy/moderation-decisions'),
  transparency: () => get<{ summary: Record<string, number | string | null> }>('/privacy/transparency/summary'),
  illegalReport: (b: { targetType: 'post' | 'comment' | 'reel' | 'reel_comment' | 'profile'; targetId: string; illegalityCategory: string; explanation: string; legalReference?: string; reporterEmail?: string; reporterName?: string; turnstileToken?: string }) =>
    post<{ report?: { id: string; status: string; targetState?: 'live' | 'removed'; notice?: string } }>('/privacy/illegal-content-reports', b),
  setConsent: (purpose: string, action: 'granted' | 'withdrawn', version: string) => post('/privacy/consents', { purpose, action, version }),
  requests: () => get<{ requests: DataRequest[] }>('/privacy/data-requests'),
  createRequest: (requestType: string, scopeDescription?: string) => post('/privacy/data-requests', { requestType, ...(scopeDescription ? { scopeDescription } : {}) }),
  consents: () => get('/privacy/consents'),
  contacts: () => get<{ contacts: { role?: string; name?: string; email?: string }[] }>('/privacy/legal/contacts'),
};

// POST /api/media/image (field "image") and /api/media/avatar (field "avatar"). The server converts to WebP and stores
// the asset as public_delivery_status='pending'; it is only shown publicly after moderator approval.
export interface UploadedMedia { id: string; type: 'image'; url: string; ownerPreviewUrl?: string; width: number; height: number; status: string }
export const media = {
  image: (file: File) => { const f = new FormData(); f.append('image', file); return apiForm<{ media: UploadedMedia }>('/media/image', f); },
  avatar: (file: File) => { const f = new FormData(); f.append('avatar', file); return apiForm<{ media: UploadedMedia }>('/media/avatar', f); },
};

// B-1 (REVIEW ONLY): legal-notice operator dashboard. Every call is admin-only on the server (requireAuth + requireAdmin);
// a non-admin gets 403. Lists carry no notifier identity and no notice text; the detail call is the only place they appear.
export interface LegalNoticeAlert { id: string | number; state: 'pending' | 'sending' | 'sent' | 'failed'; kind: string; attempts: number; lastError: string | null }
export interface LegalNoticeRow { id: string; targetType: string; category: string; status: string; targetState: 'live' | 'removed' | null; createdAt: string; processedAt: string | null; urgent: boolean; assignee: { username: string | null; role: string } | null; alert: LegalNoticeAlert | null; childSafety?: { id: string; status: string } | null }
export interface LegalNoticeSummary { pending: number; urgentPending: number; failedAlerts: number }
export interface LegalNoticeEvent { event: string; fromStatus: string | null; toStatus: string | null; detail: Record<string, unknown>; createdAt: string; actor: { username: string | null } | null }
export interface LegalNoticeDetail { id: string; targetType: string; targetId: string; category: string; explanation: string; legalReference: string | null; status: string; targetState: 'live' | 'removed' | null; decisionNote: string | null; escalatedTo: string | null; escalatedAt: string | null; processedAt: string | null; createdAt: string; urgent: boolean; notifierSignedIn: boolean; notifierContact: { name: string | null; email: string | null } | null }
export type LegalNoticeAction = 'review' | 'action' | 'dismiss' | 'escalate';
export const legalNotices = {
  list: (status: string) => get<{ reports: LegalNoticeRow[]; summary: LegalNoticeSummary }>(`/privacy/admin/illegal-content-reports?status=${encodeURIComponent(status)}`),
  detail: (id: string) => get<{ report: LegalNoticeDetail; history: LegalNoticeEvent[]; alerts: (LegalNoticeAlert & { createdAt: string; sentAt: string | null })[] }>(`/privacy/admin/illegal-content-reports/${encodeURIComponent(id)}`),
  decide: (id: string, action: LegalNoticeAction, note?: string, escalatedTo?: string) =>
    post<{ status: string }>(`/privacy/admin/illegal-content-reports/${encodeURIComponent(id)}/${action}`, { ...(note ? { note } : {}), ...(escalatedTo ? { escalatedTo } : {}) }),
  retryAlert: (alertId: string | number) => post<{ state: string }>(`/privacy/admin/operator-alerts/${encodeURIComponent(String(alertId))}/retry`, {}),
  // B-2: protected, recorded, text-only view of the reported content; and the protected child-safety escalation.
  protectedTarget: (id: string) => get<{ target: { found: boolean; text?: string; mediaAttached?: boolean; removed?: boolean } }>(`/privacy/admin/illegal-content-reports/${encodeURIComponent(id)}/protected-target`),
  childSafetyEscalate: (id: string, note: string) =>
    post<{ status: string; incidentId: string; quarantined: boolean; accountRestricted: boolean }>(`/privacy/admin/illegal-content-reports/${encodeURIComponent(id)}/child-safety-escalate`, { note, assessed: true }),
};
