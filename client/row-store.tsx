/**
 * One reading for all sidebar rows (invariant `row-costs-nothing`).
 *
 * The host mounts a badge item once per workspace row and runs every mounted `useAgents({ where })` over every agent on
 * every agent change, so a hook per row costs rows x agents each time any session says a word. Here one row carries the
 * only hook, for all of them (`createKeeper`), and each row listens to its own badge alone (`createRowViews`): it draws
 * again when that badge changes, never because something else did.
 */
import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ComponentType } from "react";

export interface RowViews<View> {
  /** Works out every mounted row's badge again and wakes only the rows whose badge changed. */
  update(): void;
  useView(workspaceId: string): View | null;
}

export function createRowViews<View>(viewOf: (workspaceId: string) => View | null, same: (a: View, b: View) => boolean): RowViews<View> {
  const rows = new Map<string, { view: View | null; listeners: Set<() => void> }>();
  const row = (workspaceId: string) => {
    let found = rows.get(workspaceId);
    if (found === undefined) rows.set(workspaceId, found = { view: viewOf(workspaceId), listeners: new Set() });
    return found;
  };
  function subscribe(workspaceId: string, listener: () => void): () => void {
    const mine = row(workspaceId);
    mine.listeners.add(listener);
    return () => {
      mine.listeners.delete(listener);
      if (mine.listeners.size === 0 && rows.get(workspaceId) === mine) rows.delete(workspaceId);
    };
  }
  return {
    update() {
      for (const [workspaceId, mine] of [...rows]) {
        const next = viewOf(workspaceId);
        if (next === mine.view || (next !== null && mine.view !== null && same(next, mine.view))) continue;
        mine.view = next;
        for (const listener of [...mine.listeners]) listener();
      }
    },
    useView(workspaceId) {
      const listen = useCallback((listener: () => void) => subscribe(workspaceId, listener), [workspaceId]);
      const read = () => row(workspaceId).view;
      return useSyncExternalStore(listen, read, read);
    },
  };
}

/** How often times that only pass ("reset due") are looked at again while a reader is mounted. */
const CLOCK_MS = 30_000;

/**
 * The one reader. Every row draws `Slot`; the first one mounted carries `useReading`, and hands it on when it leaves the
 * screen. While `needed` says no, nobody carries it, and the host builds no agent snapshots for this plugin at all.
 */
export function createKeeper<Reading>(o: {
  useReading: () => Reading;
  needed: () => boolean;
  publish: (reading: Reading) => void;
  tick?: () => void;
}): { Slot: ComponentType; update(): void } {
  const members = new Map<object, () => void>();
  let keeper: object | null = null;

  function join(member: object, listener: () => void): () => void {
    members.set(member, listener);
    keeper ??= member;
    return () => {
      members.delete(member);
      if (keeper !== member) return;
      const next = members.entries().next();
      keeper = next.done ? null : next.value[0];
      if (!next.done) next.value[1]();
    };
  }

  function Reader() {
    const reading = o.useReading();
    // A layout effect, so the rows it wakes draw in the same frame as the change.
    useLayoutEffect(() => o.publish(reading), [reading]);
    useEffect(() => {
      if (o.tick === undefined) return;
      const timer = setInterval(o.tick, CLOCK_MS);
      return () => clearInterval(timer);
    }, []);
    return null;
  }

  function Slot() {
    const [member] = useState(() => ({}));
    const listen = useCallback((listener: () => void) => join(member, listener), [member]);
    const keeps = () => keeper === member && o.needed();
    return useSyncExternalStore(listen, keeps, keeps) ? <Reader /> : null;
  }

  return { Slot, update: () => { if (keeper !== null) members.get(keeper)?.(); } };
}
