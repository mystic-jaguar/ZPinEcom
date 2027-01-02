/**
 * Size order and size guide for product pages and the cart.
 * Same rules in website-customer/src/utils/sizes.js; change them together.
 * Kids size names come from the seller side (utils/kidsSizes in website-vendor).
 */
const CLOTHES = ['XS', 'S', 'M', 'L', 'XL', 'XXL', '2XL', 'XXXL', '3XL'];

/** Position of a size; kids sizes sort by age, kids shoes from UK 1C up to UK 5. */
const rank = (size: string): number => {
    const s = size.trim();
    if (s !== '' && !isNaN(Number(s))) return Number(s);
    const clothes = CLOTHES.indexOf(s.toUpperCase());
    if (clothes !== -1) return clothes;
    if (/^newborn$/i.test(s)) return -1;
    const age = /^(\d+)-\d+(M|Y)$/i.exec(s);
    if (age) return Number(age[1]) * (age[2].toUpperCase() === 'Y' ? 12 : 1);
    const shoe = /^UK (\d+)(C?)$/i.exec(s);
    if (shoe) return Number(shoe[1]) + (shoe[2] ? 0 : 13);
    return 1e6;
};

/** What shoppers read for a category: "baby clothing" alone doesn't say which ages. */
export const categoryLabel = (name: string) =>
    name.trim().toLowerCase() === 'baby clothing' ? `${name} (0-2 years)` : name;

export const sortSizes = (sizes: string[]): string[] =>
    [...sizes].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

export interface SizeGuide { head: string[]; rows: string[][]; note: string }

const FIT_NOTE = 'Measurements are approximate — actual fit may vary slightly by style.';
const KIDS_NOTE = 'Children grow at different rates. If your child is between two sizes, go by height and pick the larger one.';

const ADULT: SizeGuide = {
    head: ['Size', 'Chest (in)', 'Length (in)', 'Shoulder (in)'],
    rows: [
        ['XS', '36', '26', '16.5'], ['S', '38', '27', '17'], ['M', '40', '28', '17.5'],
        ['L', '42', '29', '18'], ['XL', '44', '30', '18.5'], ['XXL', '46', '31', '19'],
    ],
    note: FIT_NOTE,
};

const AGE_HEAD = ['Age', 'Height (cm)', 'Chest (in)'];
const BABY_ROWS = [
    ['Newborn', 'up to 50', '15'], ['0-3M', '50-62', '16'], ['3-6M', '62-68', '17'], ['6-9M', '68-74', '18'],
    ['9-12M', '74-80', '19'], ['12-18M', '80-86', '19.5'], ['18-24M', '86-92', '20'],
];
const KIDS_CHEST = ['18', '20', '21', '22', '23', '24', '25', '26', '27', '28', '29', '30', '31.5', '33', '34.5', '36'];
const KIDS_ROWS = KIDS_CHEST.map((chest, i) => [`${i}-${i + 1}Y`, ['50-80', '80-92'][i] ?? `${80 + i * 6}-${86 + i * 6}`, chest]);

// UK sizes are a third of an inch apart; child 0 is a 4 inch last, about 1.5 cm longer than the foot.
const footCm = (n: number) => ((4 + n / 3) * 2.54 - 1.5).toFixed(1);
const SHOE_ROWS = Array.from({ length: 18 }, (_, i) => [i < 13 ? `UK ${i + 1}C` : `UK ${i - 12}`, footCm(i + 1)]);

/**
 * The guide for a product's sizes. null = these sizes explain themselves
 * (age groups for socks and caps, one size), so no guide link is shown.
 */
export const sizeGuide = (sizes: string[]): SizeGuide | null => {
    const has = (rows: string[][]) => sizes.some((s) => rows.some((r) => r[0] === s));
    if (has(BABY_ROWS)) return { head: AGE_HEAD, rows: BABY_ROWS, note: KIDS_NOTE };
    if (has(KIDS_ROWS)) return { head: AGE_HEAD, rows: KIDS_ROWS, note: KIDS_NOTE };
    if (has(SHOE_ROWS)) return { head: ['Size', 'Foot length (cm)'], rows: SHOE_ROWS, note: 'Measure from the heel to the longest toe and leave about 1 cm to grow.' };
    if (sizes.some((s) => /^(\d+-\d+[MY]|one size|free size)$/i.test(s))) return null;
    return ADULT;
};
