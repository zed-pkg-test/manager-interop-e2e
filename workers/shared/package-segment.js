/**
 * How a package name appears in a URL path and an object key.
 *
 * A three-level package `@org.project.name` is `<org>/<project>.<name>`, the
 * same split as its npm name `@org/project.name`. No level can hold a dot, so
 * the split is unambiguous and every two-segment route keeps its shape.
 */

const LEVEL = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Older two-level packages, whose levels allow no underscore. */
const OLD_LEVEL = /^[a-z0-9][a-z0-9-]*$/;

export function isLevel(value) {
  return typeof value === "string" && LEVEL.test(value);
}

/** Split a path segment, or return null when it is not a package name. */
export function splitPackageSegment(segment) {
  if (typeof segment !== "string" || segment.length > 129) return null;
  const parts = segment.split(".");
  if (parts.length === 1) return OLD_LEVEL.test(segment) ? { project: null, name: segment } : null;
  // `z1_` marks an encoded name from another registry, so no project has it.
  if (parts.length !== 2 || !parts.every(isLevel) || segment.startsWith("z1_")) return null;
  return { project: parts[0], name: parts[1] };
}

export function isPackageCoordinate(org, segment) {
  const split = splitPackageSegment(segment);
  if (!split || typeof org !== "string") return false;
  return split.project === null ? OLD_LEVEL.test(org) : isLevel(org);
}

/** Two names with one key differ only in `-` and `_`; only one may exist. */
export function collisionKey(name) {
  return name.replaceAll("_", "-");
}
