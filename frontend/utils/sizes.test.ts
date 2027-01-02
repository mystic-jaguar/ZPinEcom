import assert from 'node:assert/strict';
import { categoryLabel, sizeGuide, sortSizes } from './sizes';

assert.deepEqual(sortSizes(['10-11Y', '2-3Y', '9-10Y']), ['2-3Y', '9-10Y', '10-11Y']);
assert.deepEqual(sortSizes(['12-18M', '3-6M', 'Newborn', '0-3M']), ['Newborn', '0-3M', '3-6M', '12-18M']);
assert.deepEqual(sortSizes(['1-3Y', '0-12M', '12-16Y', '3-6Y']), ['0-12M', '1-3Y', '3-6Y', '12-16Y']);
assert.deepEqual(sortSizes(['UK 1', 'UK 13C', 'UK 2C', 'UK 10C']), ['UK 2C', 'UK 10C', 'UK 13C', 'UK 1']);
// Adult sizes keep the order they always had.
assert.deepEqual(sortSizes(['XL', 'S', 'M', 'XXL', 'L', 'XS']), ['XS', 'S', 'M', 'L', 'XL', 'XXL']);
assert.deepEqual(sortSizes(['10', '9', '11']), ['9', '10', '11']);

assert.deepEqual(sortSizes(['2-3Y', '1-2Y', '10-11Y', '0-1Y']), ['0-1Y', '1-2Y', '2-3Y', '10-11Y']);
assert.deepEqual(sizeGuide(['0-1Y'])?.rows.slice(0, 3), [['0-1Y', '50-80', '18'], ['1-2Y', '80-92', '20'], ['2-3Y', '92-98', '21']]);
assert.deepEqual(sizeGuide(['15-16Y'])?.rows.at(-1), ['15-16Y', '170-176', '36']);
assert.equal(categoryLabel('Baby Clothing'), 'Baby Clothing (0-2 years)');
assert.equal(categoryLabel('Boys Clothing'), 'Boys Clothing');
assert.equal(sizeGuide(['2-3Y'])?.head[0], 'Age');
assert.equal(sizeGuide(['0-3M'])?.rows[0][0], 'Newborn');
assert.equal(sizeGuide(['UK 5C'])?.rows.find((r) => r[0] === 'UK 5C')?.[1], '12.9');
assert.equal(sizeGuide(['3-6Y', '0-12M']), null);
assert.equal(sizeGuide(['One Size']), null);
assert.equal(sizeGuide(['M', 'L'])?.rows[0][0], 'XS');
console.log('sizes: ok');
