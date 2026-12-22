/**
 * Shared mutable state for the search index cache.
 * Extracted to its own module to avoid circular dependencies
 * between github.ts and search.ts.
 */

export let lastShaCheck = 0;

export function invalidateSearchCache() {
  lastShaCheck = 0;
}

export function updateLastShaCheck(time: number) {
  lastShaCheck = time;
}
