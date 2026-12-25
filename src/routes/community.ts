import type { FastifyInstance, FastifyRequest } from 'fastify';

import type {
  CommentRow,
  CommunityDb,
  PostRow,
  PostStatus,
  ReportReason,
  TargetType,
} from '../lib/community-db.js';
import { TEAM_AUTHOR_HASH } from '../lib/community-seed.js';
import {
  asBody,
  cleanText,
  createAccountResolver,
  createCommunityIdentity,
  requireUuid,
  type BlockCaller,
} from '../lib/community-kit.js';
import { badRequest, HttpError, rateLimited } from '../lib/errors.js';
import { cachedSnapshot, invalidateSnapshots } from '../lib/snapshot-cache.js';
import type { Store } from '../lib/store.js';
import type { Supabase } from '../lib/supabase.js';
import { localCheck } from '../services/moderation.js';
import { ruleCheck } from '../services/rule-moderation.js';

/**
 * The community ideas board: anonymous feature requests, votes, comments,
 * reports and blocks.
 *
 * **Identity.** There are no accounts. The caller is the hashed install id the
 * app already sends (`x-morsel-device-id`, see `lib/grants.ts`), hashed again
 * here with a server-only pepper into `author_hash`. That value is stored on
 * every row so an admin can trace and ban a device, and it is **never** put in
 * a response: the app gets `isMine` and per-thread labels ("op", "cook #2")
 * computed for the caller instead. A thread label is only stable within one
 * idea, so nobody can follow an author across threads.
 *
 * **Moderation.** Every post and comment passes `localCheck` and then the
 * rule-based `ruleCheck` before it is stored - no model call, so posting never
 * waits on (or fails with) an AI provider. A clear violation is refused; a
 * borderline one is published flagged `needs_review` for the admin queue.
 * Three distinct reports hide anything that slipped through
 * (`REPORT_HIDE_THRESHOLD`).
 *
 * **Abuse.** `/community/` is behind the app key and per-IP limit in
 * `guardrail.ts`; writes additionally get a per-device daily cap here. The
 * device id is client-supplied and therefore forgeable - Play Integrity / App
 * Attest is the real fix (MORSE-41) - but for a feature board that is enough.
 */

export interface CommunityOptions {
  db: CommunityDb;
  store: Store;
  /** Server-only secret mixed into `author_hash`. */
  hashPepper: string;
  /** Resolves a signed-in caller, so their blocks follow the account. Absent = device-only. */
  supabase?: Supabase;
}

/** One entry in Profile -> Blocked users. */
export interface BlockDto {
  id: string;
  /** Null for blocks made before names were kept; the app shows a placeholder. */
  name: string | null;
  createdAt: string;
}

/** Board totals sent with the first page of any tab. */
export interface BoardCounts {
  ideas: number;
  planned: number;
  shipped: number;
  /** Shipped ideas that were community suggestions, not the Morsel team's. */
  shippedFromCommunity: number;
}

export const COMMUNITY_LIMITS = {
  titleMin: 5,
  titleMax: 80,
  bodyMax: 1000,
  commentMax: 500,
  noteMax: 500,
  pageSize: 20,
} as const;

/** Per-device writes per UTC day. */
export const DAILY_WRITE_CAPS = { post: 5, comment: 30, vote: 200, report: 20, block: 20 } as const;
type WriteKind = keyof typeof DAILY_WRITE_CAPS;

const REPORT_REASONS: readonly ReportReason[] = [
  'spam',
  'offensive',
  'harassment',
  'personal_info',
  'off_topic',
  'other',
];

const TABS: Record<string, { statuses: PostStatus[]; sorts: ('top' | 'new' | 'shipped')[] }> = {
  ideas: { statuses: ['open'], sorts: ['top', 'new'] },
  planned: { statuses: ['planned', 'in_progress'], sorts: ['top', 'new'] },
  shipped: { statuses: ['shipped'], sorts: ['shipped'] },
};

// --- DTOs (the only shapes that leave the server) ----------------------------

export interface PostDto {
  id: string;
  title: string;
  body: string;
  status: Exclude<PostStatus, 'removed'>;
  shippedVersion: string | null;
  shippedAt: string | null;
  score: number;
  myVote: -1 | 0 | 1;
  commentCount: number;
  createdAt: string;
  isMine: boolean;
  /** Posted by the Morsel team (the seeded roadmap), shown with a "Morsel" tag. */
  isTeam: boolean;
}

export interface CommentDto {
  id: string;
  body: string;
  createdAt: string;
  isMine: boolean;
  /** `op` = the idea's author; otherwise a number stable within this thread only. */
  author: 'op' | number;
}

function toPostDto(row: PostRow, me: string | null, myVote: -1 | 0 | 1): PostDto {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    status: row.status as PostDto['status'],
    shippedVersion: row.shipped_version,
    shippedAt: row.shipped_at,
    score: row.score,
    myVote,
    commentCount: row.comment_count,
    createdAt: row.created_at,
    isMine: me !== null && row.author_hash === me,
    isTeam: row.author_hash === TEAM_AUTHOR_HASH,
  };
}

/** Numbers commenters by first appearance; the idea's author is always `op`. */
function toCommentDtos(post: PostRow, rows: CommentRow[], me: string | null): CommentDto[] {
  const numbers = new Map<string, number>();
  return rows.map((row) => {
    let author: CommentDto['author'] = 'op';
    if (row.author_hash !== post.author_hash) {
      if (!numbers.has(row.author_hash)) numbers.set(row.author_hash, numbers.size + 1);
      author = numbers.get(row.author_hash)!;
    }
    return {
      id: row.id,
      body: row.body,
      createdAt: row.created_at,
      isMine: me !== null && row.author_hash === me,
      author,
    };
  });
}

const rejected = () =>
  new HttpError(422, 'content_rejected', "This doesn't meet our community rules.");
const notFound = () => new HttpError(404, 'not_found', 'This idea is no longer available.');

export function registerCommunityRoutes(app: FastifyInstance, deps: CommunityOptions): void {
  const { db, store } = deps;

  const { callerOf, handleOf } = createCommunityIdentity(deps.hashPepper);
  const accountOf = createAccountResolver(deps.supabase);

  /** The device and (if signed in) account whose blocks apply to this request. */
  async function blockCaller(request: FastifyRequest, me: string | null = callerOf(request)): Promise<BlockCaller> {
    return { hash: me, userId: await accountOf(request) };
  }

  function ensureConfigured(): void {
    if (!db.configured) {
      throw new HttpError(503, 'community_unavailable', 'The ideas board is unavailable right now.');
    }
  }

  /** Resolves a writer: needs a device id, must not be banned, must be under today's cap. */
  async function writer(request: FastifyRequest, kind: WriteKind): Promise<string> {
    ensureConfigured();
    const me = callerOf(request);
    if (!me) throw new HttpError(400, 'device_required', 'Update the app to join the conversation.');
    if (await db.isBanned(me)) {
      throw new HttpError(403, 'banned', "You can't post on the ideas board.");
    }
    const day = new Date().toISOString().slice(0, 10);
    const count = await store.incrWithTtl(`community:${kind}:${me}:${day}`, 26 * 60 * 60);
    if (count > DAILY_WRITE_CAPS[kind]) {
      throw rateLimited("You've reached today's limit. Try again tomorrow.");
    }
    return me;
  }

  /** Runs the screening. Returns whether the item must be flagged for review. */
  function screen(text: string, kind: 'post' | 'comment', request: FastifyRequest): boolean {
    const local = localCheck(text);
    if (!local.allowed) {
      request.log.info({ category: local.category, kind }, 'community: rejected by local check');
      throw rejected();
    }
    const verdict = ruleCheck(text, kind);
    if (verdict.action === 'reject') {
      request.log.info({ category: verdict.category, kind }, 'community: rejected by rules');
      throw rejected();
    }
    if (verdict.action === 'review') {
      request.log.info({ category: verdict.category, kind }, 'community: flagged for review');
      return true;
    }
    return false;
  }

  /** A post that exists and is visible to everyone. */
  async function visiblePost(id: string): Promise<PostRow> {
    const post = await db.getPost(id);
    if (!post || post.hidden || post.status === 'removed') throw notFound();
    return post;
  }

  const BOARD_COUNTS_SNAPSHOT_KEY = 'community:board:counts';

  /**
   * How many posts each tab holds, and how many shipped ideas came from the
   * community rather than the Morsel team, for what the caller can see.
   * Uses the grouped Postgres RPC when available, cached via `cachedSnapshot`
   * for unfiltered callers.
   */
  async function computeBoardCounts(excludeAuthors: string[]): Promise<BoardCounts> {
    if (db.boardCounts) {
      return db.boardCounts(excludeAuthors);
    }
    const kinds = await db.listPostKinds({
      statuses: ['open', 'planned', 'in_progress', 'shipped'],
      excludeAuthors,
    });
    const shipped = kinds.filter((k) => k.status === 'shipped');
    return {
      ideas: kinds.filter((k) => k.status === 'open').length,
      planned: kinds.filter((k) => k.status === 'planned' || k.status === 'in_progress').length,
      shipped: shipped.length,
      shippedFromCommunity: shipped.filter((k) => k.author_hash !== TEAM_AUTHOR_HASH).length,
    };
  }

  async function boardCounts(
    excludeAuthors: string[],
    warn: (message: string) => void,
  ): Promise<BoardCounts> {
    if (excludeAuthors.length === 0) {
      return cachedSnapshot({
        store,
        key: BOARD_COUNTS_SNAPSHOT_KEY,
        refresh: () => computeBoardCounts([]),
        warn,
      });
    }
    return computeBoardCounts(excludeAuthors);
  }

  // --- reads --------------------------------------------------------------

  app.get('/community/posts', async (request) => {
    ensureConfigured();
    const query = (request.query ?? {}) as Record<string, string | undefined>;
    const tab = TABS[query.tab ?? 'ideas'];
    if (!tab) throw badRequest('Unknown tab.');
    const sort = tab.sorts.includes(query.sort as never)
      ? (query.sort as 'top' | 'new' | 'shipped')
      : tab.sorts[0];
    const offset = Math.max(0, Math.min(10_000, Number.parseInt(query.cursor ?? '0', 10) || 0));

    const me = callerOf(request);
    const caller = await blockCaller(request, me);
    const excludeAuthors = me || caller.userId ? await db.blockedBy(caller) : [];
    const rows = await db.listPosts({
      statuses: tab.statuses,
      sort,
      offset,
      // One extra row tells us whether there is another page without a count query.
      limit: COMMUNITY_LIMITS.pageSize + 1,
      excludeAuthors,
    });
    const page = rows.slice(0, COMMUNITY_LIMITS.pageSize);
    // Votes and first-page board counts are independent; run them in parallel.
    const [votes, counts] = await Promise.all([
      me ? db.votesBy(me, page.map((p) => p.id)) : Promise.resolve(new Map<string, 1 | -1>()),
      offset === 0 ? boardCounts(excludeAuthors, (m) => request.log.warn(m)) : Promise.resolve(undefined),
    ]);

    return {
      posts: page.map((row) => toPostDto(row, me, votes.get(row.id) ?? 0)),
      nextCursor: rows.length > page.length ? String(offset + page.length) : null,
      ...(counts ? { counts } : {}),
    };
  });

  app.get('/community/posts/:id', async (request) => {
    ensureConfigured();
    const id = requireUuid((request.params as { id?: string }).id, 'idea');
    const post = await visiblePost(id);
    const me = callerOf(request);

    const [comments, votes, blocked] = await Promise.all([
      db.listComments(id),
      me ? db.votesBy(me, [id]) : Promise.resolve(new Map<string, 1 | -1>()),
      blockCaller(request, me).then((caller) =>
        caller.hash || caller.userId ? db.blockedBy(caller) : ([] as string[]),
      ),
    ]);
    if (blocked.includes(post.author_hash)) throw notFound();
    const visible = comments.filter((c) => !blocked.includes(c.author_hash));

    return {
      post: toPostDto(post, me, votes.get(id) ?? 0),
      // Numbering runs over what this caller sees, so a block never leaves a
      // gap ("#1, #3") that hints at a hidden participant.
      comments: toCommentDtos(post, visible, me),
    };
  });

  // --- writes -------------------------------------------------------------

  app.post('/community/posts', async (request, reply) => {
    const body = asBody(request);
    const title = cleanText(body.title, { singleLine: true });
    const details = cleanText(body.body, { singleLine: false });
    if (title.length < COMMUNITY_LIMITS.titleMin || title.length > COMMUNITY_LIMITS.titleMax) {
      throw badRequest(`Titles need ${COMMUNITY_LIMITS.titleMin}-${COMMUNITY_LIMITS.titleMax} characters.`);
    }
    if (details.length > COMMUNITY_LIMITS.bodyMax) {
      throw badRequest(`Details can be at most ${COMMUNITY_LIMITS.bodyMax} characters.`);
    }

    const me = await writer(request, 'post');
    const needsReview = screen(details ? `${title}\n\n${details}` : title, 'post', request);
    const row = await db.insertPost({ author_hash: me, title, body: details, needs_review: needsReview });
    await invalidateSnapshots(store, [BOARD_COUNTS_SNAPSHOT_KEY]);
    request.log.info({ postId: row.id }, 'community: post created');
    return reply.status(201).send({ post: toPostDto(row, me, 0) });
  });

  app.delete('/community/posts/:id', async (request) => {
    ensureConfigured();
    const id = requireUuid((request.params as { id?: string }).id, 'idea');
    const me = callerOf(request);
    const post = await db.getPost(id);
    // Same answer for "not yours" and "doesn't exist": no ownership oracle.
    if (!post || !me || post.author_hash !== me || post.status === 'removed') throw notFound();
    await db.removePost(id);
    await invalidateSnapshots(store, [BOARD_COUNTS_SNAPSHOT_KEY]);
    return { deleted: true };
  });

  app.post('/community/posts/:id/vote', async (request) => {
    const id = requireUuid((request.params as { id?: string }).id, 'idea');
    const value = asBody(request).value;
    if (value !== 1 && value !== -1 && value !== 0) throw badRequest('Vote must be 1, -1 or 0.');
    const me = await writer(request, 'vote');
    const post = await visiblePost(id);
    if (post.status === 'shipped') throw badRequest('Shipped ideas can no longer be voted on.');
    await db.setVote(id, me, value);
    const updated = await db.getPost(id);
    return { score: updated?.score ?? post.score, myVote: value };
  });

  app.post('/community/posts/:id/comments', async (request, reply) => {
    const id = requireUuid((request.params as { id?: string }).id, 'idea');
    const text = cleanText(asBody(request).body, { singleLine: false });
    if (text.length < 1 || text.length > COMMUNITY_LIMITS.commentMax) {
      throw badRequest(`Comments need 1-${COMMUNITY_LIMITS.commentMax} characters.`);
    }
    const me = await writer(request, 'comment');
    const post = await visiblePost(id);
    const needsReview = screen(text, 'comment', request);
    const row = await db.insertComment({ post_id: id, author_hash: me, body: text, needs_review: needsReview });

    // The new comment's thread label depends on who else has commented.
    const thread = await db.listComments(id);
    const [dto] = toCommentDtos(post, [...thread.filter((c) => c.id !== row.id), row], me).slice(-1);
    return reply.status(201).send({ comment: dto });
  });

  app.delete('/community/comments/:id', async (request) => {
    ensureConfigured();
    const id = requireUuid((request.params as { id?: string }).id, 'comment');
    const me = callerOf(request);
    const comment = await db.getComment(id);
    if (!comment || !me || comment.author_hash !== me || comment.removed) {
      throw new HttpError(404, 'not_found', 'This comment is no longer available.');
    }
    await db.removeComment(id);
    return { deleted: true };
  });

  /** The author of a post or comment, or 404. Hidden items stay reportable/blockable. */
  async function authorOf(targetType: TargetType, targetId: string): Promise<string> {
    const target = targetType === 'post' ? await db.getPost(targetId) : await db.getComment(targetId);
    if (!target) throw notFound();
    return target.author_hash;
  }

  function parseTarget(body: Record<string, unknown>): { targetType: TargetType; targetId: string } {
    const targetType = body.targetType;
    if (targetType !== 'post' && targetType !== 'comment') throw badRequest('Unknown target type.');
    return { targetType, targetId: requireUuid(body.targetId, targetType) };
  }

  app.post('/community/reports', async (request) => {
    const body = asBody(request);
    const { targetType, targetId } = parseTarget(body);
    const reason = body.reason;
    if (typeof reason !== 'string' || !REPORT_REASONS.includes(reason as ReportReason)) {
      throw badRequest('Pick a reason for the report.');
    }
    const note = cleanText(body.note, { singleLine: false });
    if (note.length > COMMUNITY_LIMITS.noteMax) {
      throw badRequest(`Notes can be at most ${COMMUNITY_LIMITS.noteMax} characters.`);
    }

    const me = await writer(request, 'report');
    const author = await authorOf(targetType, targetId);
    if (author === me) throw badRequest("You can't report your own post.");

    const outcome = await db.insertReport({
      target_type: targetType,
      target_id: targetId,
      reporter_hash: me,
      reason: reason as ReportReason,
      note: note || null,
    });
    if (targetType === 'post' && outcome === 'recorded') {
      await invalidateSnapshots(store, [BOARD_COUNTS_SNAPSHOT_KEY]);
    }
    request.log.info({ targetType, targetId, reason, outcome }, 'community: report');
    // A repeat report is acknowledged the same way; the person did nothing wrong.
    return { reported: true };
  });

  app.post('/community/blocks', async (request) => {
    const { targetType, targetId } = parseTarget(asBody(request));
    const me = await writer(request, 'block');
    const author = await authorOf(targetType, targetId);
    if (author === me) throw badRequest("You can't block yourself.");
    if (author === TEAM_AUTHOR_HASH) throw badRequest("The Morsel team can't be blocked.");
    // Board authors have no display name; the handle is what Blocked users shows.
    await db.insertBlock({ hash: me, userId: await accountOf(request) }, author, handleOf(author));
    // Moderators see who gets blocked, but it never hides anything by itself.
    const outcome = await db.insertReport({
      target_type: targetType,
      target_id: targetId,
      reporter_hash: me,
      reason: 'blocked',
      note: null,
    });
    request.log.info({ targetType, targetId, outcome }, 'community: block');
    return { blocked: true };
  });

  // --- Blocked users (shared by the board and the recipe feed) ---------------

  app.get('/community/blocks', async (request) => {
    ensureConfigured();
    const caller = await blockCaller(request);
    if (!caller.hash && !caller.userId) return { blocks: [] as BlockDto[] };
    const entries = await db.listBlocks(caller);
    return {
      blocks: entries.map(
        (entry): BlockDto => ({ id: entry.id, name: entry.name, createdAt: entry.created_at }),
      ),
    };
  });

  app.delete('/community/blocks/:id', async (request) => {
    const id = requireUuid((request.params as { id?: string }).id, 'block');
    ensureConfigured();
    // Not `writer()`: undoing your own block needs no cap, and a ban shouldn't stop it.
    const caller = await blockCaller(request);
    if (!caller.hash && !caller.userId) {
      throw new HttpError(400, 'device_required', 'Update the app to join the conversation.');
    }
    const removed = await db.deleteBlock(caller, id);
    // Same answer for "not yours" and "doesn't exist".
    if (!removed) throw new HttpError(404, 'not_found', 'This person is no longer blocked.');
    return { unblocked: true };
  });

  /** Called once after sign-in: this device's blocks move onto the account. */
  app.post('/community/blocks/claim', async (request) => {
    ensureConfigured();
    const me = callerOf(request);
    if (!me) throw new HttpError(400, 'device_required', 'Update the app to join the conversation.');
    const userId = await accountOf(request);
    if (!userId) throw new HttpError(401, 'unauthorized', 'Sign in to keep your blocks on your account.');
    const claimed = await db.claimBlocks(me, userId);
    return { claimed };
  });
}
