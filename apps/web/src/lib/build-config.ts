// A build that lacks a setting it needs (a missing VITE_* value): nothing at runtime can fix it, so its fault screen
// says so (lib/fault.ts) instead of suggesting a retry.
export class BuildNotConfigured extends Error {
  override name = "BuildNotConfigured";
}
