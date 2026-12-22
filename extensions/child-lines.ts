/**
 * Host-aware builder for Pi's `Container.childLines` layout cache.
 *
 * Pi's internal `childLines` representation changed across releases:
 * - Pi < 1.6: no `childLines` field (mouse routing used `mouseLayout`).
 * - Pi 1.6 – 1.10: plain object `{ width, children, parts, lines }`.
 * - Pi 1.11+: `ChildLines` class instance with `{ width, children, entries, height, joined }`
 *   plus prototype methods `joinLines()`, `anchorAt()`, and `rowOf()` (used by
 *   `dispatchMouseToChildLines`, `renderChildLines`, and `ScrollView` resize anchoring).
 *
 * Probing an empty `new Container()` once reveals the active host's exact shape and
 * prototype without importing private unexported internals. Unknown future shapes
 * return `undefined` so Pi safely falls back to re-rendering instead of crashing.
 */
import { Container } from "@earendil-works/pi-tui";

export interface ChildLinesEntry {
  readonly kind: "lines";
  readonly lines: readonly string[];
}

export type ChildLinesFormat = "none" | "parts" | "entries" | "unknown";

interface ChildLinesCtor {
  new (width: number, children: unknown[], entries: ChildLinesEntry[]): Record<string, unknown>;
}

interface HostChildLinesSpec {
  readonly format: ChildLinesFormat;
  readonly proto?: object;
  readonly ctor?: ChildLinesCtor;
  readonly fastObjectCreate?: boolean;
}

export interface ChildLinesAdapter {
  getFormat(): ChildLinesFormat;
  buildFromEntries(
    width: number,
    children: unknown[],
    parts: Array<readonly string[]>,
    entries: ChildLinesEntry[] | undefined,
    lines: string[],
  ): unknown;
  build(
    width: number,
    children: unknown[],
    parts: Array<readonly string[]>,
    lines: string[],
  ): unknown;
}

interface ProbeContainer {
  childLines?: unknown;
  render(width: number): string[];
}

function inspectChildLinesHost(makeProbe: () => ProbeContainer): HostChildLinesSpec {
  try {
    const probe = makeProbe();
    if (!("childLines" in probe)) {
      return { format: "none" };
    }
    // An empty Container (children.length === 0) bypasses work-rollup's patch
    // and invokes native Container.prototype.render to populate the host format.
    probe.render(1);
    const sample = probe.childLines as
      | {
          entries?: unknown;
          parts?: unknown;
          lines?: unknown;
          joinLines?: unknown;
          constructor?: unknown;
        }
      | undefined;

    if (sample && typeof sample === "object") {
      if (Array.isArray(sample.entries) && typeof sample.joinLines === "function") {
        const proto = Object.getPrototypeOf(sample) as object | null;
        const ctor =
          typeof sample.constructor === "function" && sample.constructor !== Object
            ? (sample.constructor as ChildLinesCtor)
            : undefined;

        // Verify O(1) Object.create(proto) works without throwing (i.e. no #private
        // fields on ChildLines) so incremental chat frames stay O(1) for ChildLines
        // creation instead of re-summing every slot's height in the constructor.
        let fastObjectCreate = false;
        if (proto) {
          try {
            const sentinel = {};
            const testLines = ["x"];
            const fast = Object.create(proto) as Record<string, unknown> & {
              joinLines?: () => unknown;
              anchorAt?: (row: number) => unknown;
              rowOf?: (anchor: unknown) => unknown;
            };
            fast.width = 1;
            fast.children = [sentinel];
            fast.entries = [{ kind: "lines", lines: testLines }];
            fast.height = 1;
            fast.joined = testLines;
            const anchor =
              typeof fast.anchorAt === "function" ? fast.anchorAt(0) : undefined;
            if (
              (!ctor || fast instanceof ctor) &&
              fast.joinLines?.() === testLines &&
              (typeof fast.anchorAt !== "function" || anchor !== undefined) &&
              (typeof fast.rowOf !== "function" || fast.rowOf(anchor) === 0)
            ) {
              fastObjectCreate = true;
            }
          } catch {
            fastObjectCreate = false;
          }
        }

        if (fastObjectCreate || ctor) {
          return {
            format: "entries",
            proto: proto ?? undefined,
            ctor,
            fastObjectCreate,
          };
        }
      }

      if (Array.isArray(sample.parts) && Array.isArray(sample.lines)) {
        return { format: "parts" };
      }
    }
  } catch {
    // Fall through to "unknown" so callers clear childLines rather than fabricating an invalid shape.
  }

  return { format: "unknown" };
}

function wrapPartsAsEntries(parts: Array<readonly string[]>): ChildLinesEntry[] {
  const n = parts.length;
  const entries = new Array<ChildLinesEntry>(n);
  for (let i = 0; i < n; i++) {
    entries[i] = { kind: "lines", lines: parts[i]! };
  }
  return entries;
}

export function createChildLinesAdapter(makeProbe: () => ProbeContainer): ChildLinesAdapter {
  let cached: HostChildLinesSpec | undefined;
  const specOf = (): HostChildLinesSpec => {
    if (!cached) cached = inspectChildLinesHost(makeProbe);
    return cached;
  };

  const buildFromEntries = (
    width: number,
    children: unknown[],
    parts: Array<readonly string[]>,
    entries: ChildLinesEntry[] | undefined,
    lines: string[],
  ): unknown => {
    const spec = specOf();
    if (spec.format === "entries") {
      const resolvedEntries = entries ?? wrapPartsAsEntries(parts);
      if (spec.fastObjectCreate && spec.proto) {
        const cl = Object.create(spec.proto) as Record<string, unknown>;
        cl.width = width;
        cl.children = children;
        cl.entries = resolvedEntries;
        cl.height = lines.length;
        cl.joined = lines;
        return cl;
      }
      if (spec.ctor) {
        const cl = new spec.ctor(width, children, resolvedEntries);
        try {
          cl.joined = lines;
        } catch {
          /* ignore if joined is non-writable in a future host */
        }
        return cl;
      }
      return undefined;
    }
    if (spec.format === "parts") {
      return { width, children, parts, lines };
    }
    return undefined;
  };

  return {
    getFormat: () => specOf().format,
    buildFromEntries,
    build: (width, children, parts, lines) =>
      buildFromEntries(width, children, parts, undefined, lines),
  };
}

const hostAdapter = createChildLinesAdapter(
  () => new Container() as unknown as ProbeContainer,
);

export function getChildLinesFormat(): ChildLinesFormat {
  return hostAdapter.getFormat();
}

export function buildChildLinesFromEntries(
  width: number,
  children: unknown[],
  parts: Array<readonly string[]>,
  entries: ChildLinesEntry[] | undefined,
  lines: string[],
): unknown {
  return hostAdapter.buildFromEntries(width, children, parts, entries, lines);
}

export function buildChildLines(
  width: number,
  children: unknown[],
  parts: Array<readonly string[]>,
  lines: string[],
): unknown {
  return hostAdapter.build(width, children, parts, lines);
}
