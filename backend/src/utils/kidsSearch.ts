/**
 * Words like "boys" or "baby" describe the CATEGORY of a kids product, and
 * usually appear nowhere in its name ("Blue Striped T-Shirt"). This turns each
 * such word into a category condition.
 *
 * Same file in website-customer/backend/utils/kidsSearch.js; keep them in step.
 * Returned SQL is built from fixed strings only, never from the search text.
 * It expects the products table to be aliased `p`.
 */
const IS_KIDS = `LOWER(p.category_path->0->>'name') = 'kids'`;
const GROUP = `LOWER(p.category_path->1->>'name')`;
const notMarkedFor = (other: string) => `NOT EXISTS (
  SELECT 1 FROM product_attribute_values v
  JOIN attributes a ON a.id = v.attribute_id AND a.code = 'kids_gender'
  JOIN attribute_options o ON o.id = v.option_id
  WHERE v.product_id = p.id AND o.value = '${other}')`;
const forGender = (own: string, other: string) => `(${IS_KIDS} AND (${GROUP} IN ('${own}', 'unisex clothing')
  OR (${GROUP} IN ('baby clothing', 'kids footwear', 'kids accessories', 'toys & games') AND ${notMarkedFor(other)})))`;

const ALL = `(${IS_KIDS})`;
const BOYS = forGender('boys clothing', 'Girls');
const GIRLS = forGender('girls clothing', 'Boys');
const BABY = `(${IS_KIDS} AND (${GROUP} = 'baby clothing'
  OR LOWER(p.deepest_category_name) IN ('baby booties', 'mittens & booties sets', 'rattles & infant toys')
  OR COALESCE((p.size_quantities->>'0-1Y')::int, 0) + COALESCE((p.size_quantities->>'1-2Y')::int, 0) > 0))`;
const TOYS = `(${IS_KIDS} AND ${GROUP} = 'toys & games')`;

const WORDS = new Map<string, string>(Object.entries({
  kid: ALL, kids: ALL, child: ALL, children: ALL, childrens: ALL, toddler: ALL, toddlers: ALL,
  toy: TOYS, toys: TOYS,
  boy: BOYS, boys: BOYS, girl: GIRLS, girls: GIRLS,
  baby: BABY, babies: BABY, infant: BABY, infants: BABY, newborn: BABY,
}));

/** SQL condition for one search word, or null when it is not a kids word. */
export const kidsWordSql = (word: string): string | null =>
  WORDS.get(String(word).toLowerCase().replace(/['’]s?$/, '')) ?? null;

/** Splits a phrase: "shoes for boys" -> { sql: <boys>, rest: ['shoes'] }; null without a kids word. */
export const splitKidsSearch = (phrase: string) => {
  const words = String(phrase).toLowerCase().split(/\s+/).filter(Boolean);
  const sql = words.map(kidsWordSql).filter(Boolean);
  if (sql.length === 0) return null;
  return {
    sql: sql.join(' AND '),
    rest: words.filter((w) => !kidsWordSql(w) && w.length > 1 && w !== 'for'),
  };
};
