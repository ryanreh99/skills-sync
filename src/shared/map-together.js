// For file operations, which mostly wait for the disk: several at a time take little longer than one.
const LIMIT = 16;

/**
 * Calls work(item) for every item, up to `limit` at a time, and returns the results in the order of the items. When one fails,
 * no further one starts, the running ones end first, and the error is that of the first failed item, as in a plain loop.
 */
export async function mapTogether(items, work, limit = LIMIT) {
  const results = new Array(items.length);
  const failures = new Map();
  let next = 0;
  const runner = async () => {
    while (next < items.length && failures.size === 0) {
      const index = next;
      next += 1;
      try {
        results[index] = await work(items[index]);
      } catch (error) {
        failures.set(index, error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  if (failures.size > 0) {
    throw failures.get(Math.min(...failures.keys()));
  }
  return results;
}
