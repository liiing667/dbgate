const finalizers = [];

module.exports = {
  async run() {
    // Every registered cleanup must be attempted even if an earlier one fails. A connection close,
    // stream flush or output-file save must not be skipped because another resource cleanup threw.
    const errors = [];
    for (const func of finalizers) {
      try {
        await func();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      const error = new Error('DBGM-00000 One or more registered job finalizers failed');
      error.errors = errors;
      throw error;
    }
  },
  register(func) {
    finalizers.push(func);
  },
};
