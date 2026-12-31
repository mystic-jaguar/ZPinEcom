import { Request, Response, Router } from 'express';
import jwt from 'jsonwebtoken';
import { pool } from '../db';
import { authenticate, AuthRequest } from '../middleware/auth';
import { goneLimiter, productListLimiter, reviewLimiter, reviewUploadLimiter } from '../middleware/rateLimits';
import { generateId } from '../utils/id';
import { expandToken, tokenize } from '../utils/searchSynonyms';
import { kidsWordSql } from '../utils/kidsSearch';
import { AUTO_HIDE_THRESHOLD } from '../utils/moderationSchema';
import { withMarkup, withoutMarkup } from '../utils/pricing';
import { liveDealForProduct } from '../utils/flashDeals';
import { cacheDel, cacheDelPattern, cacheGet, cacheSet } from '../utils/redis';
import { logger } from '../utils/logger';
import { catalogZone } from '../utils/delivery';
import multer from 'multer';
import { looksLikeImage } from '../utils/imageBytes';
import { isConfigured as cloudinaryConfigured, uploadReviewImage } from '../utils/cloudinary';

// TTLs (seconds)
// Price/stock edits are made in OTHER backends (vendor app, vendor website) that
// have no access to this Redis, so nothing can invalidate these keys on write.
// The detail key is therefore validated against products.updated_at on every hit
// (see below) and can keep a long TTL; the list keys can't be validated cheaply,
// so they are kept short enough that an edit shows up within a minute.
const TTL_PRODUCT = 7200;       // 2h — individual product (revalidated per hit)
const TTL_PRODUCT_LIST = 60;    // 1m — paginated lists / categories
const TTL_SEARCH = 60;          // 1m — search results
const TTL_REVIEWS = 1800;       // 30m — reviews
// Deleted products (admin website) must not keep their photo and count here for hours.
const TTL_FRESH_CAT = 60;       // 1m — fresh categories
const TTL_NEARBY = 60;          // 1m — nearby categories

// Colour/design variants are separate product rows sharing a variant_group_id
// (2026-08-03 decision). Listings must show ONE card per group, or a jacket in
// three colours reads as three unrelated products with its reviews split three
// ways. Representative = the group's oldest in-stock row (oldest row if all are sold out —
// out-of-stock listings are shown, as on the website, with a Sold out card); the detail page's
// swatch strip cross-links the rest. Ungrouped products (most of them) pass through.
const VARIANT_PRIMARY = `(p.variant_group_id IS NULL OR p.id = (
        SELECT s.id FROM products s
        WHERE s.variant_group_id = p.variant_group_id
          AND s.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = s.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL)
        ORDER BY s.in_stock DESC, s.created_at ASC, s.id ASC LIMIT 1))`;

// Reviews belong to the listing, not the colour: every review query matches the
// whole variant group of product $1 (or just $1 when ungrouped) — same rule as
// the website's reviewController. One review per shopper per group, too.
const VARIANT_GROUP_REVIEWS = `pr.product_id IN (SELECT id FROM products WHERE id = $1 OR variant_group_id = (SELECT variant_group_id FROM products WHERE id = $1))`;

const router = Router();

// Review photos: one at a time, 5MB, same ceiling and byte-sniffing the vendor
// backend uses for KYC/product uploads (mimetype is the client's own header).
const reviewImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) =>
    file.mimetype.startsWith('image/') ? cb(null, true) : cb(new Error('Only image files are allowed')),
});

/**
 * Phase 10 — typo-tolerant search.
 *
 * Postgres' own `pg_trgm` rather than a search service: the stack already has
 * Postgres, and a trigram index answers "kurti" → "kurta" without a new
 * dependency, a new container, or an index to keep in sync.
 *
 * The extension and its index (`idx_products_name_trgm`) are part of the frozen
 * shared schema (SCHEMA_CHANGES.md) — this only CHECKS the extension is present,
 * once, and never creates anything. Absent → search stays exact-match.
 */
let trigramReady: boolean | null = null;
async function ensureTrigram(): Promise<boolean> {
  if (trigramReady !== null) return trigramReady;
  try {
    const { rows } = await pool.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'`);
    trigramReady = rows.length > 0;
    if (!trigramReady) throw new Error('pg_trgm extension not installed');
  } catch (err) {
    logger.warn('search.trigram_unavailable', {
      error: (err as any)?.message ?? String(err),
      impact: 'search stays exact-match only (see SCHEMA_CHANGES.md)',
    });
    trigramReady = false;
  }
  return trigramReady;
}

// How close a token has to be to a word inside the name to count as a typo
// match. word_similarity() scores higher than similarity() for the same pair
// (it only measures the best-matching extent), so the bar sits above the 0.3
// similarity() default: below ~0.5 "shirt" starts matching "shorts".
const WORD_SIMILARITY_THRESHOLD = 0.5;

// Top up with fuzzy matches when the literal search returned fewer than this.
// Was "only when it returned nothing", which one junk description hit defeated.
const FUZZY_TOPUP_BELOW = 5;

export function normalizeProduct(row: any) {
  // Extract sizes from size_quantities keys (e.g. {S:10, M:15} → ['S','M']).
  // Include out-of-stock sizes too so the UI can mark them as unavailable
  // instead of hiding them; availability is driven by sizeQuantities below.
  const sizeQuantities = row.size_quantities || {};
  const sizes = Object.keys(sizeQuantities);

  // Extract colors from extracted_attributes
  const attrs = row.extracted_attributes || {};
  const colors: string[] = attrs.colors || [];

  // Customer-facing price = vendor price + 20% ZPIN platform fee (see `price`
  // below). The vendor-entered MRP gets the SAME markup so the struck-through
  // price and the discount % the customer sees stay the vendor's real ones.
  const price = withMarkup(row.price);
  const originalPrice = withMarkup(row.mrp);
  const hasMrp = originalPrice > price;

  return {
    productId: row.id,
    userId: row.user_id,
    productName: row.product_name,
    description: row.description,
    categoryId: row.category_id,
    deepestCategoryName: row.deepest_category_name,
    categoryPath: row.category_path || 'All',
    price,
    originalPrice: hasMrp ? originalPrice : undefined,
    discount: hasMrp ? Math.round(((originalPrice - price) / originalPrice) * 100) : undefined,
    quantity: row.quantity,
    inStock: row.in_stock,
    images: row.images || [],
    timeStamp: row.created_at,
    rating: Number(row.average_rating) || 0,
    sizes: sizes.length > 0 ? sizes : undefined,
    colors: colors.length > 0 ? colors : undefined,
    sizeQuantities: Object.keys(sizeQuantities).length > 0 ? sizeQuantities : undefined,
    attributes: Object.keys(attrs).length > 0 ? attrs : undefined,
    variantGroupId: row.variant_group_id || undefined,
  };
}

/**
 * A product's category-driven EAV attributes, shaped exactly like the customer
 * website's Specifications card ({ code, name, unit, values[] }) so both surfaces
 * render the same list. Best-effort: never break the product page over it.
 */
async function getProductSpecifications(productId: string) {
  try {
    const { rows } = await pool.query(
      `SELECT a.code, a.name, a.unit,
              o.value AS option_value, pav.value_text, pav.value_number, pav.value_bool
       FROM product_attribute_values pav
       JOIN attributes a ON a.id = pav.attribute_id
       LEFT JOIN attribute_options o ON o.id = pav.option_id
       WHERE pav.product_id = $1::uuid
       ORDER BY a.name`,
      [productId]
    );
    const byCode = new Map<string, { code: string; name: string; unit: string | null; values: string[] }>();
    for (const r of rows) {
      const display = r.option_value ??
        (r.value_number != null ? String(r.value_number) :
        (r.value_bool != null ? (r.value_bool ? 'Yes' : 'No') : r.value_text));
      if (display == null) continue;
      if (!byCode.has(r.code)) byCode.set(r.code, { code: r.code, name: r.name, unit: r.unit, values: [] });
      byCode.get(r.code)!.values.push(display);
    }
    return Array.from(byCode.values());
  } catch {
    return [];
  }
}

const PRODUCT_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHORT_ID_REGEX = /^[A-Z0-9]{7}$/;

function isValidProductId(id: string): boolean {
  return PRODUCT_ID_REGEX.test(id) || SHORT_ID_REGEX.test(id);
}

/**
 * Resolves a product ID (UUID or 7-char short ID) to its UUID.
 * Returns null if the product doesn't exist.
 */
async function resolveProductUUID(id: string): Promise<string | null> {
  const result = await pool.query('SELECT id FROM products WHERE id = $1::uuid', [id]);
  if (result.rows.length === 0) return null;
  return result.rows[0].id as string;
}

// Review photos are only ever the URLs POST /reviews/upload handed back, i.e.
// this account's Cloudinary uploads. Anything else stored here would be served
// to every other customer straight from the review card.
const MAX_REVIEW_IMAGES = 4;
const isReviewImageUrl = (u: string) =>
  u.length <= 500 && /^https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_-]+\/image\/upload\//.test(u);

function normalizeReviewImages(images: unknown): string[] {
  if (Array.isArray(images)) {
    return images.filter((image): image is string => typeof image === 'string');
  }

  if (typeof images === 'string') {
    try {
      const parsed = JSON.parse(images);
      return Array.isArray(parsed) ? parsed.filter((image): image is string => typeof image === 'string') : [];
    } catch {
      return [];
    }
  }

  return [];
}

function mapReviewRow(row: any) {
  return {
    id: row.id,
    userId: row.user_id,
    productId: row.product_id,
    rating: Number(row.rating),
    comment: row.comment,
    images: normalizeReviewImages(row.images),
    user: {
      name: row.user_name,
      profileImage: row.user_profile_image || undefined,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isVerifiedPurchase: row.is_verified_purchase,
  };
}

function extractToken(req: Request): string | null {
  if (req.headers.authorization?.startsWith('Bearer ')) {
    return req.headers.authorization.slice(7);
  }

  const xAuthToken = req.headers['x-auth-token'];
  if (typeof xAuthToken === 'string' && xAuthToken) {
    return xAuthToken;
  }

  const cookieToken = (req as any).cookies?.token;
  if (typeof cookieToken === 'string' && cookieToken) {
    return cookieToken;
  }

  return null;
}

function getUserIdFromToken(token: string): string | null {
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET!) as { userId?: string };
    return typeof decoded?.userId === 'string' ? decoded.userId : null;
  } catch {
    return null;
  }
}

// GET /api/v1/products/recommended — personalized recommendations for authenticated user
// Signals (weighted): purchase history (+3/category), wishlist (+2/category), search terms (+1/category)
// Excludes already-purchased product IDs. Falls back to latest products if no signals.
router.get('/recommended', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const zone = catalogZone(req.query.pincode);
  const limit = Math.min(Number(req.query.limit) || 10, 30);
  const searchTerms: string[] = req.query.terms
    ? String(req.query.terms).split(',').map(t => t.trim()).filter(Boolean).slice(0, 5)
    : [];

  try {
    const categoryScores = new Map<string, number>();
    const purchasedProductIds: string[] = [];

    // Signal 1: purchase history (weight 3)
    const orderResult = await pool.query(
      `SELECT oi.product_id, p.deepest_category_name
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       JOIN products p ON p.id = oi.product_id
       WHERE o.user_id = $1 AND p.deepest_category_name IS NOT NULL`,
      [req.userId]
    );
    for (const row of orderResult.rows) {
      purchasedProductIds.push(row.product_id);
      const cat = row.deepest_category_name as string;
      categoryScores.set(cat, (categoryScores.get(cat) ?? 0) + 3);
    }

    // Signal 2: wishlist (weight 2)
    const wishlistResult = await pool.query(
      `SELECT p.deepest_category_name
       FROM wishlists w
       JOIN products p ON p.id = w.product_id
       WHERE w.user_id = $1 AND p.deepest_category_name IS NOT NULL`,
      [req.userId]
    );
    for (const row of wishlistResult.rows) {
      const cat = row.deepest_category_name as string;
      categoryScores.set(cat, (categoryScores.get(cat) ?? 0) + 2);
    }

    // Signal 3: search terms — match against deepest_category_name (weight 1)
    if (searchTerms.length > 0) {
      const termResult = await pool.query(
        `SELECT DISTINCT deepest_category_name FROM products
         WHERE is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL)
           AND deepest_category_name IS NOT NULL
           AND LOWER(deepest_category_name) = ANY($1)`,
        [searchTerms.map(t => t.toLowerCase())]
      );
      for (const row of termResult.rows) {
        const cat = row.deepest_category_name as string;
        categoryScores.set(cat, (categoryScores.get(cat) ?? 0) + 1);
      }
    }

    // No signals at all — fall back to latest products
    if (categoryScores.size === 0) {
      const fallback = await pool.query(
        `SELECT p.*,
          COALESCE(json_agg(DISTINCT pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
          COALESCE(AVG(pr.rating), 0) as average_rating
         FROM products p
         LEFT JOIN product_images pi ON pi.product_id = p.id
         LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
         WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
         GROUP BY p.id
         ORDER BY p.created_at DESC
         LIMIT $1`,
        [limit]
      );
      res.json({ success: true, products: fallback.rows.map(normalizeProduct), source: 'fallback' });
      return;
    }

    // Sort categories by score descending, take top 5
    const topCategories = [...categoryScores.entries()]
      .sort((a: [string, number], b: [string, number]) => b[1] - a[1])
      .slice(0, 5)
      .map(([cat]) => cat);

    // Fetch products from top categories, excluding already-purchased items
    const result = await pool.query(
      `SELECT p.*,
        COALESCE(json_agg(DISTINCT pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
        COALESCE(AVG(pr.rating), 0) as average_rating
       FROM products p
       LEFT JOIN product_images pi ON pi.product_id = p.id
       LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
       WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
         AND p.deepest_category_name = ANY($1)
         AND p.id != ALL($2)
       GROUP BY p.id
       ORDER BY p.created_at DESC
       LIMIT $3`,
      [topCategories, purchasedProductIds.length > 0 ? purchasedProductIds : [''], limit]
    );

    res.json({ success: true, products: result.rows.map(normalizeProduct), source: 'personalized' });
  } catch (err) {
    logger.error('recommended_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// A user-typed search term is a LIKE *pattern* unless its wildcards are
// escaped: "%" alone matched every product, "_" matched any character.
const escapeLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');

// Record a committed app search in search_logs for the admin "Top searched"
// card — same row shape as the website's logSearch (productController.js), with
// source='app'. The app searches as you type, so only requests the app marks
// `log=1` (enter, a tapped term, a tapped result) count; logging every debounced
// keystroke would fill the card with prefixes. Fire-and-forget: a logging
// failure can never break search.
function logSearch(req: Request, q: string, resultsCount: number): void {
  if (req.query.log !== '1' || q.length > 200) return;
  pool.query(
    `INSERT INTO search_logs (query, normalized_query, results_count, source)
     VALUES ($1, $2, $3, 'app')`,
    [q, q.toLowerCase().replace(/\s+/g, ' '), resultsCount]
  ).catch(err => logger.warn('search.log_failed', { error: err?.message ?? String(err) }));
}

// GET /api/v1/products/search?q=&log=1 — full-text product name search with related products
router.get('/search', productListLimiter, async (req: Request, res: Response): Promise<void> => {
  const zone = catalogZone(req.query.pincode);
  const q = (req.query.q as string || '').trim();
  const limit = Math.min(Number(req.query.limit) || 50, 200);

  if (!q) {
    res.json({ success: true, products: [], related: [] });
    return;
  }

  // Search was the only read route here that never cached, though TTL_SEARCH
  // had been declared for it all along. Every debounced keystroke that reached
  // the server ran the full scan; popular queries repeat constantly across
  // users, so this collapses them onto one. Same 1m TTL reasoning as the list
  // keys: price/stock edits happen in other backends that cannot invalidate
  // this Redis, so the window is kept short rather than invalidated.
  const cacheKey = `search:${q.toLowerCase()}:l${limit}${zone.key}`;
  const cached = await cacheGet(cacheKey);
  if (cached) { logSearch(req, q, (cached as any).products?.length ?? 0); res.json(cached); return; }

  try {
    // Normalize query — treat "keychain" and "key chain" as equivalent
    const normalized = q.replace(/\s+/g, '').toLowerCase();
    const spaced = q.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();

    // Multi-word queries used to be matched as one blob: "blue cotton kurta"
    // only hit if a single field contained that literal string. Match per token
    // instead — every token must appear SOMEWHERE (AND across tokens), each
    // token independently synonym-expanded and typo-corrected (OR within it).
    // "boys", "baby"... name a category, not a word in the product (utils/kidsSearch).
    const hasKidsWord = tokenize(q).some(kidsWordSql);
    const tokens = tokenize(q).filter((t) => !(hasKidsWord && t === 'for'));
    const kidsRank: string[] = [];
    const params: any[] = [`%${escapeLike(normalized)}%`, `%${escapeLike(spaced)}%`];

    // Fields a token may match. brand and search_tags were never searched at
    // all, so a brand name only worked when it happened to be in product_name.
    const fieldMatch = (i: number) =>
      `(p.product_name ILIKE $${i} OR p.description ILIKE $${i}
        OR p.deepest_category_name ILIKE $${i} OR p.brand ILIKE $${i}
        OR array_to_string(p.search_tags, ' ') ILIKE $${i})`;

    // Corrected tokens feed the relevance ranking below, so a misspelled query
    // still ranks by what the user meant.
    const corrected: string[] = [];
    const tokenClauses = (tokens.length > 0 ? tokens : [q.toLowerCase()]).map((tok) => {
      const kidsSql = kidsWordSql(tok);
      if (kidsSql) kidsRank.push(kidsSql);
      const expansions = kidsSql ? [tok] : expandToken(tok);
      corrected.push(expansions[0] ?? tok);
      const ors = expansions.map((t) => {
        params.push(`%${escapeLike(t)}%`);
        return fieldMatch(params.length);
      });
      if (kidsSql) ors.push(kidsSql);
      return `(${ors.join(' OR ')})`;
    });

    // Ranking. The schema already maintains products.search_vector (weighted
    // A=name, B=description, C=tags) via a trigger, plus a GIN index — search
    // ignored all of it and ordered by created_at, so an exact name match sat
    // below any newer product that merely mentioned the word in its description.
    // Tier on where the match landed first (robust even if search_vector was
    // never backfilled for old rows), then refine with ts_rank, then recency.
    const correctedQuery = corrected.join(' ');
    params.push(correctedQuery);                       // exact
    const pExact = params.length;
    params.push(`${escapeLike(correctedQuery)}%`);     // prefix
    const pPrefix = params.length;
    params.push(`%${escapeLike(correctedQuery)}%`);    // contains
    const pContains = params.length;
    params.push(correctedQuery);                       // tsquery
    const pTsq = params.length;

    const RELEVANCE = `${kidsRank.length ? `
      (CASE WHEN ${kidsRank.join(' AND ')} THEN 1 ELSE 0 END) DESC,` : ''}
      (CASE
         WHEN LOWER(p.product_name) = $${pExact} THEN 3
         WHEN LOWER(p.product_name) LIKE $${pPrefix} THEN 2
         WHEN LOWER(p.product_name) LIKE $${pContains} THEN 1
         ELSE 0
       END) DESC,
      ts_rank(
        COALESCE(p.search_vector, to_tsvector('english', COALESCE(p.product_name, ''))),
        plainto_tsquery('english', $${pTsq})
      ) DESC`;

    params.push(limit);

    const result = await pool.query(
      `SELECT p.*,
        COALESCE(json_agg(DISTINCT pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
        COALESCE(AVG(pr.rating), 0) as average_rating
       FROM products p
       LEFT JOIN product_images pi ON pi.product_id = p.id
       LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
       WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
         AND (
           LOWER(REPLACE(p.product_name, ' ', '')) LIKE $1
           OR LOWER(p.product_name) LIKE $2
           OR (${tokenClauses.join(' AND ')})
         )
       GROUP BY p.id
       ORDER BY ${RELEVANCE}, p.created_at DESC
       LIMIT $${params.length}`,
      params
    );

    // Thin results — try again allowing typos anywhere in the query, not just
    // on words that happen to be synonym keys. This used to fire only on ZERO
    // rows, so one junk description match suppressed it entirely.
    let rows = result.rows;
    if (rows.length < FUZZY_TOPUP_BELOW && q.length >= 3 && await ensureTrigram()) {
      const found = new Set(rows.map((r: any) => r.id));
      // word_similarity(token, name) scores the best-matching WORD inside the
      // name, so one typo in a three-word query no longer drags the whole
      // query's score under the threshold the way similarity() did. Averaging
      // over tokens keeps every token accountable.
      const fuzzy = await pool.query(
        `SELECT p.*,
          COALESCE(json_agg(DISTINCT pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
          COALESCE(AVG(pr.rating), 0) as average_rating,
          ms.score AS match_score
         FROM products p
         CROSS JOIN LATERAL (
           SELECT AVG(GREATEST(
             word_similarity(t, LOWER(p.product_name)),
             word_similarity(t, LOWER(COALESCE(p.deepest_category_name, ''))),
             word_similarity(t, LOWER(COALESCE(p.brand, '')))
           )) AS score
           FROM unnest($1::text[]) AS t
         ) ms
         LEFT JOIN product_images pi ON pi.product_id = p.id
         LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
         WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
           AND ms.score > $2
         GROUP BY p.id, ms.score
         ORDER BY ms.score DESC, p.created_at DESC
         LIMIT $3`,
        [tokens.length > 0 ? tokens : [q.toLowerCase()], WORD_SIMILARITY_THRESHOLD, limit]
      );
      // Literal matches keep their ranking; fuzzy ones top up below them.
      const extra = fuzzy.rows.filter((r: any) => !found.has(r.id));
      rows = [...rows, ...extra].slice(0, limit);
    }

    const products = rows.map(normalizeProduct);

    // Fetch related products — same deepest_category_name, excluding already found
    let related: any[] = [];
    if (products.length > 0) {
      const categories = [...new Set(products.map((p: any) => p.deepestCategoryName).filter(Boolean))];
      const foundIds = products.map((p: any) => p.productId);

      const relatedResult = await pool.query(
        `SELECT p.*,
          COALESCE(json_agg(DISTINCT pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
          COALESCE(AVG(pr.rating), 0) as average_rating
         FROM products p
         LEFT JOIN product_images pi ON pi.product_id = p.id
         LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
         WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
           AND p.deepest_category_name = ANY($1)
           AND p.id != ALL($2)
         GROUP BY p.id
         ORDER BY p.created_at DESC
         LIMIT 10`,
        [categories, foundIds]
      );
      related = relatedResult.rows.map(normalizeProduct);
    }

    const response = { success: true, products, related };
    await cacheSet(cacheKey, response, TTL_SEARCH);
    logSearch(req, q, products.length);
    res.json(response);
  } catch (err) {
    logger.error('search_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// POST /api/v1/products/gone { ids } — which of these are no longer in the shop (deleted,
// unapproved, seller suspended). Every open app asks this once a minute for what it has on
// screen, so it is one primary-key lookup and never cached.
const MAX_GONE_IDS = 500;
router.post('/gone', goneLimiter, async (req: Request, res: Response): Promise<void> => {
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length > MAX_GONE_IDS || !ids.every((id) => typeof id === 'string' && PRODUCT_ID_REGEX.test(id))) {
    res.status(400).json({ success: false, message: `ids must be a list of at most ${MAX_GONE_IDS} product ids` });
    return;
  }
  try {
    const { rows } = await pool.query(
      `SELECT p.id FROM products p WHERE p.id = ANY($1::uuid[]) AND p.is_approved = true
         AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL)`,
      [ids]
    );
    const there = new Set(rows.map((r: any) => String(r.id)));
    res.json({ success: true, gone: ids.filter((id) => !there.has(id.toLowerCase())) });
  } catch (err) {
    // Never answer "gone" on a database error: that would empty every open app.
    logger.error('gone_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/v1/products/nearby — product counts per nearby category based on location context
// Since products don't have coordinates, we return counts per category
// filtered by the 4 nearby categories: Men, Women, Kids, Makeup
router.get('/nearby', async (req: Request, res: Response): Promise<void> => {
  const zone = catalogZone(req.query.pincode);
  // Each tile opens the listing for `subCategory`, so it is counted the same way:
  // an exact name anywhere in the product's category path. ("women" contains "men",
  // which is why this is not a LIKE.)
  const NEARBY_CATEGORIES = [
    { name: 'Men',    rootCategory: 'Fashion', subCategory: 'Men'    },
    { name: 'Women',  rootCategory: 'Fashion', subCategory: 'Women'  },
    { name: 'Kids',   rootCategory: 'Kids',    subCategory: 'Kids'   },
    { name: 'Makeup', rootCategory: 'Beauty',  subCategory: 'Makeup' },
  ];

  const cacheKey = `products:nearby${zone.key}`;
  const cached = await cacheGet(cacheKey);
  if (cached) { res.json(cached); return; }

  try {
    const results = await Promise.all(
      NEARBY_CATEGORIES.map(async (cat) => {
        const likeConditions = `EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(p.category_path::jsonb, '[]'::jsonb)) AS elem
          WHERE LOWER(elem->>'name') = $1
        )`;
        const params = [cat.subCategory.toLowerCase()];

        const countResult = await pool.query(
          `SELECT COUNT(*) FROM products p WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql} AND (${likeConditions})`,
          params
        );

        // Get one representative image
        const imgResult = await pool.query(
          `SELECT pi.image_url FROM products p
           JOIN product_images pi ON pi.product_id = p.id
           WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql} AND (${likeConditions})
           LIMIT 1`,
          params
        );

        return {
          name: cat.name,
          rootCategory: cat.rootCategory,
          subCategory: cat.subCategory,
          count: Number(countResult.rows[0].count),
          imageUrl: imgResult.rows[0]?.image_url || null,
        };
      })
    );

    const response = { success: true, data: results };
    await cacheSet(cacheKey, response, TTL_NEARBY);
    res.json(response);
  } catch (err) {
    logger.error('nearby_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/v1/products/fresh-categories — top 5 categories with the most recently added product
router.get('/fresh-categories', async (req: Request, res: Response): Promise<void> => {
  const zone = catalogZone(req.query.pincode);
  const cacheKey = `products:fresh-categories${zone.key}`;
  const cached = await cacheGet(cacheKey);
  if (cached) { res.json(cached); return; }

  try {
    const result = await pool.query(`
      SELECT DISTINCT ON (deepest_category_name)
        deepest_category_name,
        category_path,
        MAX(created_at) OVER (PARTITION BY deepest_category_name) AS latest_at,
        (SELECT image_url FROM product_images WHERE product_id = p.id LIMIT 1) AS image_url
      FROM products p
      WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
        AND deepest_category_name IS NOT NULL
        AND deepest_category_name != ''
      ORDER BY deepest_category_name, created_at DESC
    `);

    // Sort by latest_at desc, take top 5
    const sorted = result.rows
      .sort((a: any, b: any) => new Date(b.latest_at).getTime() - new Date(a.latest_at).getTime())
      .slice(0, 5);

    const categories = sorted.map(r => ({
      name: r.deepest_category_name,
      categoryPath: r.category_path,
      imageUrl: r.image_url || null,
      latestAt: r.latest_at,
    }));

    const response = { success: true, data: categories };
    await cacheSet(cacheKey, response, TTL_FRESH_CAT);
    res.json(response);
  } catch (err) {
    logger.error('freshcategories_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Whitelist of sort keys → SQL ORDER BY clause (prevents SQL injection via sort param).
// Every clause ends with `p.id ASC` as a stable tiebreaker so OFFSET-based pagination
// is deterministic — without it, rows that tie on the sort column (e.g. many products
// sharing the same created_at after a bulk seed) get reordered between pages, causing
// duplicate/skipped products as the user scrolls.
const CATEGORY_SORT: Record<string, string> = {
  relevance: 'p.created_at DESC, p.id ASC',
  new: 'p.created_at DESC, p.id ASC',
  price_low: 'p.price ASC, p.id ASC',
  price_high: 'p.price DESC, p.id ASC',
  rating: 'COALESCE(AVG(pr.rating), 0) DESC, p.id ASC',
};

// Parse "0-500,500-1000,5000-" → [{ min: 0, max: 500 }, ...]. A blank bound means open-ended.
function parsePriceBands(raw: string): { min: number | null; max: number | null }[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((band) => {
      const [lo, hi] = band.split('-');
      const min = lo !== undefined && lo !== '' && Number.isFinite(Number(lo)) ? Number(lo) : null;
      const max = hi !== undefined && hi !== '' && Number.isFinite(Number(hi)) ? Number(hi) : null;
      return { min, max };
    })
    .filter((b) => b.min !== null || b.max !== null);
}

// GET /api/v1/products/category/:categoryName — filter by category name
// Supports server-side pagination (page, limit), sorting (sort), and filtering by
// price (priceBands), customer rating (minRating), and brand/deepest category (brands).
router.get('/category/:categoryName', productListLimiter, async (req: Request, res: Response): Promise<void> => {
  const zone = catalogZone(req.query.pincode);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100); // default 20, max 100
  const offset = (page - 1) * limit;
  const { categoryName } = req.params;

  // Parse and normalize filter/sort inputs
  const sortKey = String(req.query.sort || 'relevance');
  const orderBy = CATEGORY_SORT[sortKey] || CATEGORY_SORT.relevance;
  const minRating = Math.min(Math.max(Number(req.query.minRating) || 0, 0), 5);
  const brands = String(req.query.brands || '')
    .split(',')
    .map((b) => b.trim().toLowerCase())
    .filter(Boolean);
  const priceBandsRaw = String(req.query.priceBands || '').trim();
  const priceBands = parsePriceBands(priceBandsRaw);
  // ?within=Fashion>Women : the category's ancestors. "T-Shirts" exists under men,
  // women and kids, so the name alone mixes them. Older app builds don't send it.
  // Punctuation is ignored because the app writes "Co-Ords", the database "co-ords".
  const within = String(req.query.within || '')
    .toLowerCase().split('>')
    .map((n) => n.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean)
    .slice(0, 6);
  const withinSql = (params: any[]) => within.map((name) => {
    params.push(name);
    return ` AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(p.category_path::jsonb, '[]'::jsonb)) AS anc
          WHERE regexp_replace(LOWER(anc->>'name'), '[^a-z0-9]', '', 'g') = $${params.length}
        )`;
  }).join('');

  const cacheKey =
    `products:category:${categoryName.toLowerCase()}:w${within.join('>')}:p${page}:l${limit}` +
    `:s${sortKey}:r${minRating}:b${brands.join('|')}:pb${priceBandsRaw}${zone.key}`;
  const cached = await cacheGet(cacheKey);
  if (cached) { res.json(cached); return; }

  // Use exact case-insensitive match for deepest_category_name,
  // and a JSON element match for category_path to avoid substring false-positives
  // e.g. "shirts" should NOT match "t-shirts" or "sweatshirts"
  try {
    // $1 is always the category name. Subsequent filter params are appended dynamically.
    const params: any[] = [categoryName];
    let where = `p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
      AND (
        LOWER(p.deepest_category_name) = LOWER($1)
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN p.category_path IS NOT NULL
                 THEN p.category_path::jsonb
                 ELSE '[]'::jsonb
            END
          ) AS elem
          WHERE LOWER(elem->>'name') = LOWER($1)
        )
      )`;

    where += withinSql(params);

    // Price bands → OR group, e.g. (price >= 0 AND price < 500) OR (price >= 5000)
    // The bands the user picked are DISPLAY prices (markup included), but p.price
    // is the raw vendor price — so convert the bounds back before comparing.
    if (priceBands.length > 0) {
      const bandConds = priceBands.map((b) => {
        const parts: string[] = [];
        if (b.min !== null) { params.push(withoutMarkup(b.min)); parts.push(`p.price >= $${params.length}`); }
        if (b.max !== null) { params.push(withoutMarkup(b.max)); parts.push(`p.price < $${params.length}`); }
        return `(${parts.join(' AND ')})`;
      });
      where += ` AND (${bandConds.join(' OR ')})`;
    }

    // Brand filter — brand maps to the product's deepest category name
    if (brands.length > 0) {
      params.push(brands);
      where += ` AND LOWER(p.deepest_category_name) = ANY($${params.length})`;
    }

    // minRating is applied as a HAVING clause on the aggregated rating
    const having = minRating > 0 ? `HAVING COALESCE(AVG(pr.rating), 0) >= ${minRating}` : '';

    // Count distinct matching products (grouped so HAVING/rating filter is honored)
    const countResult = await pool.query(
      `SELECT COUNT(*) FROM (
         SELECT p.id
         FROM products p
         LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
         WHERE ${where}
         GROUP BY p.id
         ${having}
       ) sub`,
      params
    );
    const total = Number(countResult.rows[0].count);

    // Distinct brands (deepest category names) available within this category,
    // ignoring the active brand/price/rating filters so the filter UI stays complete.
    const brandParams: any[] = [categoryName];
    const brandWithin = withinSql(brandParams);
    const brandsResult = await pool.query(
      `SELECT DISTINCT p.deepest_category_name AS name
       FROM products p
       WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
         AND p.deepest_category_name IS NOT NULL
         AND p.deepest_category_name <> ''
         AND (
           LOWER(p.deepest_category_name) = LOWER($1)
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(
               CASE WHEN p.category_path IS NOT NULL
                    THEN p.category_path::jsonb
                    ELSE '[]'::jsonb
               END
             ) AS elem
             WHERE LOWER(elem->>'name') = LOWER($1)
           )
         )${brandWithin}
       ORDER BY p.deepest_category_name ASC`,
      brandParams
    );

    const pageParams = [...params, limit, offset];
    const result = await pool.query(
      `SELECT p.*,
        COALESCE(json_agg(DISTINCT pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
        COALESCE(AVG(pr.rating), 0) as average_rating
       FROM products p
       LEFT JOIN product_images pi ON pi.product_id = p.id
       LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
       WHERE ${where}
       GROUP BY p.id
       ${having}
       ORDER BY ${orderBy}
       LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
      pageParams
    );

    const response = {
      success: true,
      products: result.rows.map(normalizeProduct),
      brands: brandsResult.rows.map((r: any) => r.name),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit,
        hasNextPage: page * limit < total,
        hasPrevPage: page > 1,
      },
    };
    await cacheSet(cacheKey, response, TTL_PRODUCT_LIST);
    res.json(response);
  } catch (err) {
    logger.error('getproductsbycategory_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// Storefront listing rules shared by the shop routes below.
const LISTED = `p.is_approved = true AND ${VARIANT_PRIMARY}`;

// Shop card fields. `image` is shop_image_url (public shop photo) — never
// shop_photo_url, which is a KYC upload. product_categories is read through
// to_jsonb so this still runs if that website-added column isn't there.
const SHOP_FIELDS = `
  u.id::text AS id,
  COALESCE(NULLIF(btrim(MAX(sbd.business_name)), ''), u.name) AS name,
  MAX(sbd.business_description) AS description,
  MAX(sbd.shop_image_url) AS image,
  COALESCE(bool_or(sbd.is_verified OR sbd.kyc_status = 'approved'), false) AS verified,
  COUNT(DISTINCT p.id)::int AS product_count,
  ROUND(AVG(pr.rating)::numeric, 1) AS rating,
  COUNT(pr.rating)::int AS review_count,
  CASE WHEN COUNT(DISTINCT p.id) > 0
    THEN array_remove(array_agg(DISTINCT lower(cr.root_name)), NULL)
    ELSE ARRAY(SELECT lower(e) FROM seller_business_details x,
      jsonb_array_elements_text(CASE WHEN jsonb_typeof(to_jsonb(x)->'product_categories') = 'array'
           THEN to_jsonb(x)->'product_categories' ELSE '[]'::jsonb END) e
     WHERE x.user_id::text = u.id::text)
  END AS categories`;

const SHOP_FROM = `
  WITH RECURSIVE cat_root AS (
    SELECT id, name AS root_name FROM categories WHERE parent_id IS NULL
    UNION ALL
    SELECT c.id, cr.root_name FROM categories c JOIN cat_root cr ON c.parent_id = cr.id
  )
  SELECT ${SHOP_FIELDS}
    FROM users u
    LEFT JOIN seller_business_details sbd ON sbd.user_id::text = u.id::text
    LEFT JOIN products p ON p.user_id = u.id AND ${LISTED}
    LEFT JOIN cat_root cr ON cr.id = p.category_id
    LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
   WHERE u.user_role = 'seller' AND u.is_active IS NOT FALSE AND u.deleted_at IS NULL`;

const SHOP_GROUP = `GROUP BY u.id, u.name`;

function shopRow(r: any) {
  return { ...r, rating: r.rating == null ? null : Number(r.rating), categories: r.categories || [] };
}

// GET /api/v1/products/shops — shop directory (every active seller in the zone,
// including ones with nothing listed yet). Same set as the website's /shops.
router.get('/shops', productListLimiter, async (req: Request, res: Response): Promise<void> => {
  const zone = catalogZone(req.query.pincode, 'u.id');
  const cacheKey = `products:shops${zone.key}`;
  const cached = await cacheGet(cacheKey);
  if (cached) { res.json(cached); return; }
  try {
    const { rows } = await pool.query(`${SHOP_FROM}${zone.sql} ${SHOP_GROUP} ORDER BY COUNT(DISTINCT p.id) DESC, 2`);
    const response = { success: true, shops: rows.map(shopRow) };
    await cacheSet(cacheKey, response, 300);
    res.json(response);
  } catch (err) {
    logger.error('getshops_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/v1/products/shops/:sellerId — one shop + its listed products (paged,
// optional ?q= name filter). 404 if the seller isn't an active shop in the zone.
router.get('/shops/:sellerId', productListLimiter, async (req: Request, res: Response): Promise<void> => {
  const zone = catalogZone(req.query.pincode, 'u.id');
  const sellerId = String(req.params.sellerId || '').slice(0, 64);
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 60);
  const q = String(req.query.q || '').trim().slice(0, 80);
  try {
    const shopRes = await pool.query(`${SHOP_FROM} AND u.id::text = $1${zone.sql} ${SHOP_GROUP}`, [sellerId]);
    if (shopRes.rows.length === 0) { res.status(404).json({ success: false, message: 'Shop not found' }); return; }

    const params: any[] = [sellerId];
    let where = `p.user_id::text = $1 AND ${LISTED}`;
    if (q) { params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`); where += ` AND p.product_name ILIKE $${params.length}`; }
    const total = Number((await pool.query(`SELECT COUNT(*) FROM products p WHERE ${where}`, params)).rows[0].count);
    const result = await pool.query(
      `SELECT p.*,
        COALESCE(json_agg(DISTINCT pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
        COALESCE(AVG(pr.rating), 0) as average_rating
       FROM products p
       LEFT JOIN product_images pi ON pi.product_id = p.id
       LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
       WHERE ${where}
       GROUP BY p.id
       ORDER BY p.created_at DESC, p.id ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit]
    );
    res.json({
      success: true,
      shop: shopRow(shopRes.rows[0]),
      products: result.rows.map(normalizeProduct),
      pagination: {
        currentPage: page, totalPages: Math.ceil(total / limit), totalItems: total,
        itemsPerPage: limit, hasNextPage: page * limit < total, hasPrevPage: page > 1,
      },
    });
  } catch (err) {
    logger.error('getshop_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/v1/products — all products (paginated)
router.get('/', productListLimiter, async (req: Request, res: Response): Promise<void> => {
  const zone = catalogZone(req.query.pincode);
  const page = Number(req.query.page) || 1;
  const limit = Math.min(Number(req.query.limit) || 50, 200); // default 50, max 200
  const offset = (page - 1) * limit;

  const cacheKey = `products:all:p${page}:l${limit}${zone.key}`;
  const cached = await cacheGet(cacheKey);
  if (cached) { res.json(cached); return; }

  try {
    const countResult = await pool.query(`SELECT COUNT(*) FROM products p WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}`);
    const total = Number(countResult.rows[0].count);

    const result = await pool.query(
      `SELECT p.*,
        COALESCE(json_agg(pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
        COALESCE(AVG(pr.rating), 0) as average_rating
       FROM products p
       LEFT JOIN product_images pi ON pi.product_id = p.id
       LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
       WHERE p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL) AND ${VARIANT_PRIMARY}${zone.sql}
       GROUP BY p.id
       ORDER BY p.created_at DESC, p.id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const response = {
      success: true,
      products: result.rows.map(normalizeProduct),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit,
        hasNextPage: page * limit < total,
        hasPrevPage: page > 1,
      },
    };
    await cacheSet(cacheKey, response, TTL_PRODUCT_LIST);
    res.json(response);
  } catch (err) {
    logger.error('getproducts_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// GET /api/v1/products/:id
/**
 * Merge the product's live flash deal into a detail payload.
 *
 * Applied AFTER the cache read on both paths and never stored in the cached
 * blob: a deal starts and ends on a clock, and the cache stamp only tracks
 * products.updated_at, so a cached page would keep advertising a deal that
 * expired up to 2h ago (or miss one that just started).
 */
async function attachDeal(response: any, productId: string): Promise<any> {
  const deal = await liveDealForProduct(productId);
  if (!deal) return response;
  const dealPrice = withMarkup(deal.dealPrice);
  const base = Number(response?.data?.price) || 0;
  return {
    ...response,
    data: {
      ...response.data,
      dealPrice,
      dealEndsAt: deal.endsAt,
      dealLabel: deal.label,
      dealStockRemaining: deal.stockRemaining,
      dealDiscountPercent: base > 0 ? Math.round(((base - dealPrice) / base) * 100) : 0,
    },
  };
}

router.get('/:id', async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  // Accept both UUID format (legacy) and 7-char alphanumeric IDs
  if (!isValidProductId(id)) {
    res.status(404).json({ success: false, message: 'Product not found' });
    return;
  }

  // A cached detail page is only served if products.updated_at still matches the
  // stamp taken when it was cached. A vendor price edit (any backend, plus the
  // `update_products_updated_at` trigger) bumps that column, so the next request
  // rebuilds instead of serving the old price for up to 2h.
  //
  // The stamp also covers the product's colour-variant siblings, because the
  // `variants` list below is part of this cached payload. Adding a Blue jacket
  // does not touch the Red row's updated_at, so on its own stamp the Red page
  // would keep serving a cached variants list with no Blue in it for up to 2h —
  // Blue showed Red and Green, but never the other way round.
  const cacheKey = `product:${id}`;
  const cached = await cacheGet<{ stamp: string; response: unknown }>(cacheKey);
  let freshStamp: string | null = null;
  try {
    const stampRow = await pool.query(
      `SELECT p.updated_at,
              (SELECT MAX(s.updated_at) FROM products s
                WHERE s.variant_group_id = p.variant_group_id AND s.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = s.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL)) AS group_updated_at,
              (SELECT COUNT(*) FROM products s
                WHERE s.variant_group_id = p.variant_group_id AND s.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = s.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL)) AS group_size
         FROM products p WHERE p.id = $1::uuid`,
      [id]
    );
    const r = stampRow.rows[0];
    // COUNT as well as MAX: removing or unapproving a sibling lowers the count
    // while leaving the group's newest updated_at untouched.
    freshStamp = r
      ? [r.updated_at, r.group_updated_at, r.group_size]
          .map((v: any) => String(v?.valueOf?.() ?? v))
          .join('|')
      : null;
  } catch { /* fall through to a full rebuild */ }
  if (cached?.response && freshStamp && cached.stamp === freshStamp) {
    res.json(await attachDeal(cached.response, id));
    return;
  }

  try {
    const result = await pool.query(
      `SELECT p.*,
        COALESCE(json_agg(DISTINCT pi.image_url) FILTER (WHERE pi.image_url IS NOT NULL), '[]') as images,
        COALESCE(AVG(pr.rating), 0) as average_rating,
        u.name as seller_name,
        (u.is_live IS NOT FALSE) as seller_is_live,
        sp.personal_address as seller_address
       FROM products p
       LEFT JOIN product_images pi ON pi.product_id = p.id
       LEFT JOIN product_reviews pr ON pr.product_id = p.id AND pr.is_hidden = false
       LEFT JOIN users u ON u.id = p.user_id
       LEFT JOIN seller_profiles sp ON sp.user_id = p.user_id
       WHERE p.id = $1::uuid AND p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL)
       GROUP BY p.id, u.name, u.is_live, sp.personal_address`,
      [id]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ success: false, message: 'Product not found' });
      return;
    }

    // Sibling color/design variants (vendor-website feature: each color is its
    // own product row, linked by variant_group_id). Absent for most products.
    let variants: Array<{ id: string; label: string; thumbnail?: string; price: number; inStock: boolean }> = [];
    const variantGroupId = result.rows[0].variant_group_id;
    if (variantGroupId) {
      const siblings = await pool.query(
        `SELECT p.id, p.variant_label, p.price, p.in_stock,
                (SELECT pi.image_url FROM product_images pi
                 WHERE pi.product_id = p.id ORDER BY pi.display_order, pi.created_at LIMIT 1) AS thumbnail
         FROM products p
         WHERE p.variant_group_id = $1 AND p.is_approved = true AND EXISTS (SELECT 1 FROM users su WHERE su.id = p.user_id AND su.is_active IS NOT FALSE AND su.deleted_at IS NULL)
         ORDER BY p.created_at`,
        [variantGroupId]
      );
      variants = siblings.rows.map((v) => ({
        id: v.id,
        label: v.variant_label || 'Untitled',
        thumbnail: v.thumbnail || undefined,
        price: withMarkup(v.price),
        inStock: v.in_stock,
      }));
    }

    const specifications = await getProductSpecifications(result.rows[0].id);

    // Seller name is inline; the address is detail-only and the app keeps it
    // behind a "More information" reveal (never in listings or search).
    const response = {
      success: true,
      data: {
        ...normalizeProduct(result.rows[0]),
        sellerName: result.rows[0].seller_name || undefined,
        sellerAddress: result.rows[0].seller_address || undefined,
        // users.is_live — the seller's go-live toggle. Same field name and same
        // meaning as the customer website's ProductDetail: advisory here, enforced
        // server-side at checkout.
        sellerIsLive: result.rows[0].seller_is_live !== false,
        variants: variants.length > 1 ? variants : undefined,
        specifications: specifications.length > 0 ? specifications : undefined,
      },
    };
    if (freshStamp) await cacheSet(cacheKey, { stamp: freshStamp, response }, TTL_PRODUCT);
    res.json(await attachDeal(response, id));
  } catch (err) {
    logger.error('getproduct_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// POST /api/v1/products/reviews/upload
// Hosts one review photo and returns its URL; the URL is then sent in the
// `images` array of the review POST/PUT. Declared before the /:id routes so the
// literal path always wins.
router.post('/reviews/upload', authenticate, reviewUploadLimiter, reviewImageUpload.single('image'), async (req: AuthRequest, res: Response): Promise<void> => {
  if (!cloudinaryConfigured()) {
    res.status(503).json({ success: false, message: 'Image uploads are not available right now' });
    return;
  }
  if (!req.file?.buffer || !looksLikeImage(req.file.buffer)) {
    res.status(400).json({ success: false, message: 'Please choose a valid image file' });
    return;
  }

  try {
    const url = await uploadReviewImage(req.file.buffer, req.userId as string);
    res.status(201).json({ success: true, data: { url } });
  } catch (err) {
    logger.error('reviewimageupload_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Failed to upload image' });
  }
});

// GET /api/v1/products/:id/reviews
router.get('/:id/reviews', async (req: Request, res: Response): Promise<void> => {
  if (!isValidProductId(req.params.id)) {
    res.status(404).json({ success: false, message: 'Product not found' });
    return;
  }

  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 100);
    const offset = (page - 1) * limit;
    const mineOnly = String(req.query.mine || '').toLowerCase() === 'true' || String(req.query.mine || '') === '1';

    let mineUserId: string | null = null;

    if (mineOnly) {
      const token = extractToken(req);
      if (!token) {
        res.json({
          success: true,
          data: [],
          pagination: {
            currentPage: page,
            totalPages: 0,
            totalItems: 0,
            itemsPerPage: limit,
            hasNextPage: false,
            hasPrevPage: false,
          },
        });
        return;
      }

      mineUserId = getUserIdFromToken(token);
      if (!mineUserId) {
        res.json({
          success: true,
          data: [],
          pagination: {
            currentPage: page,
            totalPages: 0,
            totalItems: 0,
            itemsPerPage: limit,
            hasNextPage: false,
            hasPrevPage: false,
          },
        });
        return;
      }
    }

    const productUUID = await resolveProductUUID(req.params.id);
    if (!productUUID) {
      res.status(404).json({ success: false, message: 'Product not found' });
      return;
    }

    // For the public list, identify the (optional) requester so we can hide
    // reviews written by users they've blocked. This view is per-user, so it
    // bypasses the shared cache; only anonymous public requests are cached.
    let requesterId: string | null = null;
    if (!mineOnly) {
      const token = extractToken(req);
      requesterId = token ? getUserIdFromToken(token) : null;
    }
    const canUseCache = !mineOnly && !requesterId;

    if (canUseCache) {
      const cacheKey = `product:${productUUID}:reviews:p${page}:l${limit}`;
      const cached = await cacheGet(cacheKey);
      if (cached) { res.json(cached); return; }
    }

    // Shared public WHERE clause: never show hidden (moderated) reviews, and
    // exclude any authors the requester has blocked.
    const blockedFilter = requesterId
      ? ` AND pr.user_id::text NOT IN (SELECT blocked_user_id FROM user_blocks WHERE blocker_user_id = $2)`
      : '';

    const result = await pool.query(
      mineOnly
        ? `SELECT pr.*, u.name as user_name, NULL::text as user_profile_image
           FROM product_reviews pr
           JOIN users u ON u.id = pr.user_id::text
           WHERE ${VARIANT_GROUP_REVIEWS} AND pr.user_id::text = $2
           ORDER BY pr.created_at DESC
           LIMIT $3 OFFSET $4`
        : `SELECT pr.*, u.name as user_name, NULL::text as user_profile_image
           FROM product_reviews pr
           JOIN users u ON u.id = pr.user_id::text
           WHERE ${VARIANT_GROUP_REVIEWS} AND pr.is_hidden = false${blockedFilter}
           ORDER BY pr.created_at DESC
           LIMIT $${requesterId ? 3 : 2} OFFSET $${requesterId ? 4 : 3}`,
      mineOnly
        ? [productUUID, mineUserId, limit, offset]
        : requesterId
          ? [productUUID, requesterId, limit, offset]
          : [productUUID, limit, offset]
    );

    const countResult = await pool.query(
      mineOnly
        ? `SELECT COUNT(*) FROM product_reviews pr WHERE ${VARIANT_GROUP_REVIEWS} AND pr.user_id::text = $2`
        : `SELECT COUNT(*) FROM product_reviews pr WHERE ${VARIANT_GROUP_REVIEWS} AND pr.is_hidden = false${blockedFilter}`,
      mineOnly
        ? [productUUID, mineUserId]
        : requesterId
          ? [productUUID, requesterId]
          : [productUUID]
    );
    const total = Number(countResult.rows[0].count);

    // Star distribution over ALL visible reviews, not just this page — the app
    // draws the 5/4/3/2/1 bars from it and the page only ever holds 10 rows.
    const distResult = await pool.query(
      mineOnly
        ? `SELECT pr.rating, COUNT(*)::int AS count FROM product_reviews pr WHERE ${VARIANT_GROUP_REVIEWS} AND pr.user_id::text = $2 GROUP BY pr.rating`
        : `SELECT pr.rating, COUNT(*)::int AS count FROM product_reviews pr WHERE ${VARIANT_GROUP_REVIEWS} AND pr.is_hidden = false${blockedFilter} GROUP BY pr.rating`,
      mineOnly ? [productUUID, mineUserId] : requesterId ? [productUUID, requesterId] : [productUUID]
    );
    const ratingCounts: Record<string, number> = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
    for (const row of distResult.rows) ratingCounts[String(row.rating)] = Number(row.count);

    const response = {
      success: true,
      data: result.rows.map(mapReviewRow),
      ratingCounts,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit,
        hasNextPage: page * limit < total,
        hasPrevPage: page > 1,
      },
    };

    // Only cache anonymous public review pages (per-user block views aren't shared)
    if (canUseCache) {
      await cacheSet(`product:${productUUID}:reviews:p${page}:l${limit}`, response, TTL_REVIEWS);
    }

    res.json(response);
  } catch (err) {
    logger.error('getreviews_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// POST /api/v1/products/:id/reviews
router.post('/:id/reviews', authenticate, reviewLimiter, async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isValidProductId(req.params.id)) {
    res.status(404).json({ success: false, message: 'Product not found' });
    return;
  }

  const { rating, comment, images } = req.body;
  const parsedRating = Number(rating);
  const parsedComment = typeof comment === 'string' ? comment.trim() : '';

  if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
    res.status(400).json({ success: false, message: 'Rating must be between 1 and 5' });
    return;
  }
  if (!parsedComment) {
    res.status(400).json({ success: false, message: 'Rating and comment are required' });
    return;
  }
  if (parsedComment.length > 2000) {
    res.status(400).json({ success: false, message: 'Comment must be 2000 characters or fewer' });
    return;
  }

  if (images !== undefined && !Array.isArray(images)) {
    res.status(400).json({ success: false, message: 'Images must be an array of strings' });
    return;
  }
  const normalizedImages = normalizeReviewImages(images);
  if (images !== undefined && normalizedImages.length !== images.length) {
    res.status(400).json({ success: false, message: 'Images must be an array of strings' });
    return;
  }
  if (normalizedImages.length > MAX_REVIEW_IMAGES || !normalizedImages.every(isReviewImageUrl)) {
    res.status(400).json({ success: false, message: `Images must be up to ${MAX_REVIEW_IMAGES} uploaded review photos` });
    return;
  }

  try {
    // Verify product exists and resolve UUID
    const product = await pool.query('SELECT id FROM products WHERE id = $1::uuid', [req.params.id]);
    if (product.rows.length === 0) {
      res.status(404).json({ success: false, message: 'Product not found' });
      return;
    }
    const productUUID = product.rows[0].id as string;

    // Prevent duplicate reviews from the same user
    const existing = await pool.query(
      `SELECT pr.id FROM product_reviews pr WHERE ${VARIANT_GROUP_REVIEWS} AND pr.user_id::text = $2`,
      [productUUID, req.userId]
    );
    if (existing.rows.length > 0) {
      res.status(409).json({ success: false, message: 'You have already reviewed this product' });
      return;
    }

    // "Verified purchase" = this shopper has a non-cancelled order with the
    // product. Same query as website-customer reviewController.js.
    const purchase = await pool.query(
      `SELECT 1 FROM orders o
       INNER JOIN order_items oi ON o.id = oi.order_id
       WHERE o.user_id = $1 AND oi.product_id = $2 AND o.status <> 'cancelled' LIMIT 1`,
      [req.userId, productUUID]
    );

    await pool.query(
      // id is a uuid with a DB default - never pass the 7-char generateId() here
      `INSERT INTO product_reviews (product_id, user_id, rating, comment, images, is_verified_purchase, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW(),NOW())`,
      [productUUID, req.userId, parsedRating, parsedComment, JSON.stringify(normalizedImages), purchase.rows.length > 0]
    );
    // Invalidate product cache (rating changed) and all review pages
    await Promise.all([
      cacheDelPattern('product:*:reviews:*'),
      cacheDel(`product:${productUUID}`, `product:${req.params.id}`),
    ]);
    res.status(201).json({ success: true, message: 'Review added' });
  } catch (err) {
    logger.error('addreview_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// PUT /api/v1/products/:id/reviews/:reviewId
router.put('/:id/reviews/:reviewId', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isValidProductId(req.params.id)) {
    res.status(404).json({ success: false, message: 'Product not found' });
    return;
  }

  const { rating, comment, images } = req.body;

  if (rating === undefined && comment === undefined && images === undefined) {
    res.status(400).json({ success: false, message: 'No review fields provided' });
    return;
  }

  if (rating !== undefined) {
    const parsedRating = Number(rating);
    if (!Number.isInteger(parsedRating) || parsedRating < 1 || parsedRating > 5) {
      res.status(400).json({ success: false, message: 'Rating must be between 1 and 5' });
      return;
    }
  }

  if (comment !== undefined && (typeof comment !== 'string' || !comment.trim())) {
    res.status(400).json({ success: false, message: 'Comment cannot be empty' });
    return;
  }

  if (images !== undefined && !Array.isArray(images)) {
    res.status(400).json({ success: false, message: 'Images must be an array of strings' });
    return;
  }

  const normalizedImages = images !== undefined ? normalizeReviewImages(images) : [];
  if (images !== undefined && normalizedImages.length !== images.length) {
    res.status(400).json({ success: false, message: 'Images must be an array of strings' });
    return;
  }
  if (normalizedImages.length > MAX_REVIEW_IMAGES || !normalizedImages.every(isReviewImageUrl)) {
    res.status(400).json({ success: false, message: `Images must be up to ${MAX_REVIEW_IMAGES} uploaded review photos` });
    return;
  }

  try {
    const productUUID = await resolveProductUUID(req.params.id);
    if (!productUUID) {
      res.status(404).json({ success: false, message: 'Product not found' });
      return;
    }

    const existing = await pool.query(
      `SELECT id, user_id::text as user_id, product_id, rating, comment, images
       FROM product_reviews
       WHERE id = $1 AND product_id = $2`,
      [req.params.reviewId, productUUID]
    );

    if (existing.rows.length === 0) {
      res.status(404).json({ success: false, message: 'Review not found' });
      return;
    }

    if (existing.rows[0].user_id !== req.userId) {
      res.status(403).json({ success: false, message: 'You can only edit your own review' });
      return;
    }

    const nextRating = rating !== undefined ? Number(rating) : Number(existing.rows[0].rating);
    const nextComment = comment !== undefined ? String(comment).trim() : String(existing.rows[0].comment);
    const nextImages = images !== undefined ? normalizedImages : normalizeReviewImages(existing.rows[0].images);

    await pool.query(
      `UPDATE product_reviews
       SET rating = $1,
           comment = $2,
           images = $3,
           updated_at = NOW()
       WHERE id = $4 AND product_id = $5 AND user_id::text = $6`,
      [nextRating, nextComment, JSON.stringify(nextImages), req.params.reviewId, productUUID, req.userId]
    );

    await Promise.all([
      cacheDelPattern('product:*:reviews:*'),
      cacheDel(`product:${productUUID}`, `product:${req.params.id}`),
    ]);

    res.json({ success: true, message: 'Review updated' });
  } catch (err) {
    logger.error('updatereview_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// DELETE /api/v1/products/:id/reviews/:reviewId
router.delete('/:id/reviews/:reviewId', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  if (!isValidProductId(req.params.id)) {
    res.status(404).json({ success: false, message: 'Product not found' });
    return;
  }

  try {
    const productUUID = await resolveProductUUID(req.params.id);
    if (!productUUID) {
      res.status(404).json({ success: false, message: 'Product not found' });
      return;
    }

    const existing = await pool.query(
      `SELECT id, user_id::text as user_id
       FROM product_reviews
       WHERE id = $1 AND product_id = $2`,
      [req.params.reviewId, productUUID]
    );

    if (existing.rows.length === 0) {
      res.status(404).json({ success: false, message: 'Review not found' });
      return;
    }

    if (existing.rows[0].user_id !== req.userId) {
      res.status(403).json({ success: false, message: 'You can only delete your own review' });
      return;
    }

    await pool.query(
      `DELETE FROM product_reviews
       WHERE id = $1 AND product_id = $2 AND user_id::text = $3`,
      [req.params.reviewId, productUUID, req.userId]
    );

    await Promise.all([
      cacheDelPattern('product:*:reviews:*'),
      cacheDel(`product:${productUUID}`, `product:${req.params.id}`),
    ]);

    res.json({ success: true, message: 'Review deleted' });
  } catch (err) {
    logger.error('deletereview_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

// POST /api/v1/products/:id/reviews/:reviewId/report
// Report a review as abusive/objectionable (App Store guideline 1.2). After
// AUTO_HIDE_THRESHOLD distinct reports the review is auto-hidden pending
// manual moderation, which the team commits to completing within 24 hours.
router.post('/:id/reviews/:reviewId/report', authenticate, reviewLimiter, async (req: AuthRequest, res: Response): Promise<void> => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';

  try {

    const reviewRes = await pool.query(
      'SELECT id, product_id, user_id::text as user_id FROM product_reviews WHERE id = $1',
      [req.params.reviewId]
    );
    if (reviewRes.rows.length === 0) {
      res.status(404).json({ success: false, message: 'Review not found' });
      return;
    }
    const review = reviewRes.rows[0];

    if (review.user_id === req.userId) {
      res.status(400).json({ success: false, message: 'You cannot report your own review' });
      return;
    }

    // Idempotent: re-reporting just refreshes the reason, never double-counts.
    await pool.query(
      `INSERT INTO review_reports (id, review_id, reporter_user_id, reason, created_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (review_id, reporter_user_id)
       DO UPDATE SET reason = EXCLUDED.reason, created_at = NOW()`,
      [generateId(), req.params.reviewId, req.userId, reason || null]
    );

    const countRes = await pool.query(
      'SELECT COUNT(*)::int AS count FROM review_reports WHERE review_id = $1',
      [req.params.reviewId]
    );
    const reportCount = Number(countRes.rows[0].count);

    let hidden = false;
    if (reportCount >= AUTO_HIDE_THRESHOLD) {
      await pool.query(
        'UPDATE product_reviews SET is_hidden = true, updated_at = NOW() WHERE id = $1',
        [req.params.reviewId]
      );
      hidden = true;
      await cacheDelPattern('product:*:reviews:*');
    }

    res.json({
      success: true,
      message: 'Thanks for reporting. Our team reviews reports within 24 hours.',
      hidden,
    });
  } catch (err) {
    logger.error('reportreview_error', { error: (err as any)?.message ?? String(err) });
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

export default router;
