/**
 * Minimal lodash surface used by controllers/archive.js in the dependency-free node:test suite.
 * Only members actually required at module load / route call time are implemented.
 */
function zip(...arrays) {
  const length = Math.max(...arrays.map(array => (array ? array.length : 0)));
  const result = [];
  for (let i = 0; i < length; i += 1) {
    result.push(arrays.map(array => (array ? array[i] : undefined)));
  }
  return result;
}

module.exports = { zip };
