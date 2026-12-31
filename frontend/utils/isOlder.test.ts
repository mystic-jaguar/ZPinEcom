import assert from 'node:assert';
import { isOlder } from './isOlder';

assert.equal(isOlder('1.0.1', '1.0.2'), true);
assert.equal(isOlder('1.0.9', '1.0.10'), true, 'numbers, not text');
assert.equal(isOlder('1.0', '1.0.1'), true);
assert.equal(isOlder('1.0.2', '1.0.2'), false);
assert.equal(isOlder('1.0', '1.0.0'), false);
assert.equal(isOlder('2.0.0', '1.9.9'), false);
assert.equal(isOlder('exposdk:54', '1.0.0'), false, 'not a version: never blocked');
console.log('isOlder: all checks passed');
