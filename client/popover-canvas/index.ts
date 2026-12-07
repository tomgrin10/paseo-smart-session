// Vendored from paseo-plugin-kit v0.5.0-beta.0 (popover-canvas/index.ts). Do not edit; change the kit and run `paseo-kit vendor popover-canvas <dir>`.
/**
 * Plugin popovers on Paseo 0.20+ are a raw bounded canvas (getpaseo/paseo#12088): the host no longer wraps the body
 * in a ScrollView or pads it, a wide popover is capped at 440px with overflow hidden, and a compact sheet at 80% of
 * the screen. Older hosts still pad (12px) and scroll the body for us, so a plugin that pads itself there gets double
 * padding, and a ScrollView of its own nests inside the host's.
 *
 * `popoverCanvas` returns a component that gives the body exactly what the old host gave it (12px padding, 8px gap,
 * one scroller) on a raw-canvas host, and passes the body through untouched on an older one.
 *
 * Signal: the plugin client SDK exposes no app version and no popover flag, so this reads the client capabilities
 * that shipped in the same app release as the raw canvas (Paseo 0.20.0): `addComposerPillItem` (#12019) and
 * `addAction` (#12122). Both live on the app side, like the popover itself, so a 0.20 app on an older daemon still
 * reads as raw.
 *
 * React and the host components are passed in, so this file imports nothing and runs under node's tests.
 */

/** What Paseo 0.19 and older put around a popover body: `{ padding: spacing[3], gap: spacing[2] }`. */
export const HOST_POPOVER_CONTENT = { padding: 12, gap: 8 } as const;

/** True when this app hands popovers a raw canvas (Paseo 0.20.0 or later). */
export function hostPopoversAreRawCanvas(client: unknown): boolean {
  const c = client as { addComposerPillItem?: unknown; addAction?: unknown } | null | undefined;
  return typeof c?.addComposerPillItem === "function" || typeof c?.addAction === "function";
}

type Style = Record<string, unknown>;
type Node = unknown;
type CreateElement = (type: unknown, props: Record<string, unknown> | null, ...children: Node[]) => Node;
/**
 * Accepts React's overloaded `createElement` as is: a target taking `never` arguments takes any function, so strict
 * `tsc` with React's types needs no cast at the call site.
 */
type AnyCreateElement<Element> = (...args: never[]) => Element;

export interface PopoverCanvasDeps<Element = unknown> {
  /** React's `createElement`; the component returns what it returns, so `<Canvas>` typechecks as JSX. */
  createElement: AnyCreateElement<Element>;
  Fragment: unknown;
  View: unknown;
  /** `ScrollView` from `@getpaseo/plugin/client/ui`, so a compact sheet's drag and the scroller cooperate. */
  ScrollView: unknown;
}

export interface PopoverCanvasProps {
  children?: Node;
  /** Pinned above the scroller on a raw canvas; on an older host it scrolls with the body, as before. */
  header?: Node;
  /** Pinned below the scroller on a raw canvas; on an older host it scrolls with the body, as before. */
  footer?: Node;
  /** Merged into the scroller's content style (raw canvas only), such as a wider padding. */
  contentStyle?: Style;
  testID?: string;
}

/**
 * `raw` is `hostPopoversAreRawCanvas(client)`, read once where the plugin registers its popover.
 */
export function popoverCanvas<Element>(deps: PopoverCanvasDeps<Element>, raw: boolean): (props: PopoverCanvasProps) => Element {
  const { Fragment, View, ScrollView } = deps;
  const h = deps.createElement as unknown as CreateElement;
  return function PopoverCanvas({ children, header, footer, contentStyle, testID }: PopoverCanvasProps): Element {
    if (!raw) return h(Fragment, null, header ?? null, children ?? null, footer ?? null) as Element;
    const { padding, gap } = HOST_POPOVER_CONTENT;
    return h(View, { style: { flex: 1, minHeight: 0 }, testID },
      header == null ? null : h(View, { style: { paddingHorizontal: padding, paddingTop: padding } }, header),
      h(ScrollView, { style: { flex: 1 }, contentContainerStyle: { padding, gap, ...contentStyle }, keyboardShouldPersistTaps: "handled" }, children ?? null),
      footer == null ? null : h(View, { style: { paddingHorizontal: padding, paddingBottom: padding } }, footer),
    ) as Element;
  };
}
