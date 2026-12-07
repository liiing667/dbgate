const finalizer = require('./finalizer');

test('finalizer runs every registered cleanup even when one fails', async () => {
  const calls = [];
  finalizer.register(async () => {
    calls.push('first');
    throw new Error('DBGM-00000 first cleanup failed');
  });
  finalizer.register(async () => {
    calls.push('second');
  });

  await expect(finalizer.run()).rejects.toThrow('One or more registered job finalizers failed');
  expect(calls).toEqual(['first', 'second']);
});
