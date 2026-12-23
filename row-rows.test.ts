/**
 * `row-costs-nothing`: a sidebar row does no work when some other session changes.
 *
 * Draws the real row badges with React on a host with 200 workspaces and 1,000 agents, and counts what one agent's
 * change costs: how many agents the bundle's hooks look at, and how many rows draw again. A `useAgents({ where })` in
 * every row looks at 400,000.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import * as zod from "zod";
// @ts-expect-error plain JavaScript, shared by the repo's checks
import { buildOptions, instantiateBundle } from "./check-lib.mjs";
import { PauseSchema } from "./shared/guard/policy.ts";

const require = createRequire(import.meta.url);
const React = require("react") as typeof import("react");
const { act, create } = require("react-test-renderer") as { act: (run: () => void) => void; create: (tree: unknown) => { update(tree: unknown): void; unmount(): void } };
const { useSyncExternalStoreWithSelector } = require("use-sync-external-store/shim/with-selector") as { useSyncExternalStoreWithSelector: Function };
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const DIR = dirname(fileURLToPath(import.meta.url));

interface Agent { id: string; workspaceId: string; status: string }
type Query = { where?: (agent: Agent) => boolean; groupBy?: (agent: Agent) => string | readonly string[] };
const sameList = (a: readonly unknown[], b: readonly unknown[]) => a.length === b.length && a.every((item, i) => item === b[i]);

/** The host's agents as Paseo 0.20+ hands them out: a new list on every change, and a query run over all of it. */
function hostAgents(agents: Agent[]) {
  let list = agents;
  const refs = new Map<string, { id: string }>();
  const refOf = (id: string) => refs.get(id) ?? refs.set(id, { id }).get(id)!;
  const listeners = new Set<() => void>();
  const cost = { looked: 0, hooks: () => listeners.size };
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  function useAgents(query: Query = {}) {
    const [project] = React.useState(() => {
      let items: readonly unknown[] = [];
      let groups: readonly { key: string; items: readonly unknown[] }[] = [];
      return (all: Agent[], q: Query) => {
        cost.looked += all.length;
        const kept = all.filter((agent) => !q.where || q.where(agent));
        if (!q.groupBy) { const next = kept.map((agent) => refOf(agent.id)); return sameList(items, next) ? items : (items = next); }
        const by = new Map<string, unknown[]>();
        for (const agent of kept) for (const key of [q.groupBy(agent)].flat() as string[]) by.set(key, [...by.get(key) ?? [], refOf(agent.id)]);
        const next = [...by].map(([key, found]) => { const old = groups.find((group) => group.key === key); return old && sameList(old.items, found) ? old : { key, items: found }; });
        return sameList(groups, next) ? groups : (groups = next);
      };
    });
    return useSyncExternalStoreWithSelector(subscribe, () => list, () => list, (all: Agent[]) => project(all, query), Object.is);
  }
  return {
    cost, useAgents,
    set(next: Agent[]) { act(() => { list = next; for (const listener of [...listeners]) listener(); }); },
    get list() { return list; },
  };
}

const code = esbuild.build({
  ...buildOptions(`${DIR}/index.client.tsx`, DIR, "client"),
  entryPoints: undefined,
  stdin: { resolveDir: DIR, loader: "ts", contents: `
    export { contributeRowBadges } from "./client/row-badges.tsx";
    export { hostAgentState } from "./client/host-agents.ts";
    export { publishGuard } from "./client/guard/status.ts";
    export { publishSubscriptions } from "./client/subscriptions.ts";` },
} as esbuild.BuildOptions).then((built) => built.outputFiles![0]!.text);

async function sidebar(t: TestContext, agents: Agent[], { older = false } = {}) {
  const host = hostAgents(agents);
  const drawn = { rows: 0 };
  const shown = new Map<string, string>();
  const Row = React.createContext("");
  const Badge = (props: { label?: string; icon?: string }) => {
    const row = React.useContext(Row);
    drawn.rows += 1;
    React.useLayoutEffect(() => { shown.set(`${row}/${props.icon}`, props.label ?? ""); return () => { shown.delete(`${row}/${props.icon}`); }; });
    return null;
  };
  const any = new Proxy({}, { get: () => () => null });
  const modules: Record<string, unknown> = {
    react: React, "react/jsx-runtime": require("react/jsx-runtime"), "react-native": any, "@tanstack/react-query": {}, zod,
    "@getpaseo/plugin": await import("@getpaseo/plugin"),
    "@getpaseo/plugin/client": older ? {} : { useAgent: () => null, useAgents: host.useAgents },
    "@getpaseo/plugin/client/ui": { WorkspaceRowBadge: Badge, ComposerPill: () => null, Icon: () => null },
  };
  const bundle = instantiateBundle(await code, (id: string) => modules[id] ?? any) as Record<string, Function>;
  const items: { id: string; Component: React.ComponentType<{ workspaceId: string }> }[] = [];
  const client = { addWorkspaceRowBadgeItem: (item: (typeof items)[number]) => { items.push(item); return () => {}; }, addComposerPillItem: () => () => {} };
  const directory = { current: () => new Map(host.list.map((agent) => [agent.id, { workspaceId: agent.workspaceId, closed: agent.status === "closed" }])), ...directoryOf(host) };
  const removers = bundle.contributeRowBadges!(client, older ? directory : bundle.hostAgentState!(client)) as (() => void)[];
  const tree = (rows: string[]) => rows.map((id) => React.createElement(Row.Provider, { key: id, value: id }, items.map((item) => React.createElement(item.Component, { key: item.id, workspaceId: id }))));
  let root!: ReturnType<typeof create>;
  act(() => { root = create(null); });
  t.after(() => { act(() => root.unmount()); for (const remove of removers) remove(); });
  return {
    host, drawn, shown, directory,
    rows: (ids: string[]) => act(() => root.update(tree(ids))),
    guard: (pauses: unknown[]) => act(() => { bundle.publishGuard!({ governor: "active", pauses, inbox: [] }); }),
    accounts: (agentsOn: Record<string, string>, zerosub = true) => act(() => { bundle.publishSubscriptions!({ zerosub, accounts: [{ id: "main", name: "Main" }, { id: "two", name: "Account 2" }], agents: agentsOn }); }),
  };
}

function directoryOf(host: ReturnType<typeof hostAgents>) {
  let version = 0;
  const listeners = new Set<() => void>();
  return {
    version: () => version,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    change(next: Agent[]) { act(() => { host.set(next); version += 1; for (const listener of [...listeners]) listener(); }); },
  };
}

const ROWS = Array.from({ length: 200 }, (_, i) => `w${i}`);
const many = (): Agent[] => Array.from({ length: 1_000 }, (_, i) => ({ id: `a${i}`, workspaceId: `w${i % 200}`, status: "idle" }));
const change = (list: Agent[], id: string, patch: Partial<Agent>) => list.map((agent) => agent.id === id ? { ...agent, ...patch } : agent);
const hold = (agentId: string, workspaceId: string) => PauseSchema.parse({
  id: `p-${agentId}`, agentId, workspaceId, provider: "claude", title: "Refactor", windowId: "five_hour", anchorResetsAt: null,
  pausedAt: "2026-11-05T14:30:00Z", lastUserMessageAt: null, turnId: null, phase: "waiting", note: null, settledAt: null,
});

test("row-costs-nothing: a session at work costs the sidebar one look at the agents and no drawing", async (t) => {
  const s = await sidebar(t, many());
  s.rows(ROWS);
  s.accounts(Object.fromEntries(many().map((agent) => [agent.id, "main"])));
  assert.equal(s.shown.size, 200);
  assert.equal(s.shown.get("w7/UserRound"), "Main");
  s.host.cost.looked = 0; s.drawn.rows = 0;
  for (let i = 0; i < 10; i++) s.host.set(change(s.host.list, "a3", { status: i % 2 ? "idle" : "running" }));
  t.diagnostic(`per change: ${s.host.cost.looked / 10} agents looked at, ${s.drawn.rows / 10} badges drawn, ${s.host.cost.hooks()} hooks mounted`);
  assert.ok(s.host.cost.looked / 10 <= 2_000, `${s.host.cost.looked / 10} agents looked at per change`);
  assert.equal(s.drawn.rows, 0);
});

test("row-costs-nothing: with nothing held and no accounts to name, no agent hook is mounted", async (t) => {
  const s = await sidebar(t, many());
  s.rows(ROWS); s.guard([]); s.accounts({}, false);
  assert.equal(s.host.cost.hooks(), 0);
  s.guard([hold("a3", "w3")]);
  assert.equal(s.host.cost.hooks(), 1);
  assert.deepEqual([...s.shown], [["w3/Pause", "Held"]]);
  s.guard([]);
  assert.equal(s.host.cost.hooks(), 0);
  assert.equal(s.shown.size, 0);
});

test("row-costs-nothing: a new reading draws only the rows whose badge changed", async (t) => {
  const s = await sidebar(t, many());
  const on = Object.fromEntries(many().map((agent) => [agent.id, "main"]));
  s.rows(ROWS); s.accounts(on);
  s.drawn.rows = 0;
  s.accounts({ ...on });
  assert.equal(s.drawn.rows, 0);
  s.accounts({ ...on, a5: "two" });
  assert.equal(s.drawn.rows, 1);
  assert.equal(s.shown.get("w5/UserRound"), "2 accounts");
});

for (const older of [false, true]) {
  test(`row-badges: badges follow sessions that open, close, move and go (${older ? "Paseo 0.17-0.19" : "0.20+"})`, async (t) => {
    const s = await sidebar(t, [{ id: "a", workspaceId: "w1", status: "idle" }, { id: "b", workspaceId: "w1", status: "idle" }], { older });
    const set = (next: Agent[]) => older ? s.directory.change(next) : s.host.set(next);
    s.rows(["w1", "w2"]);
    s.accounts({ a: "main", b: "two", c: "two" }); s.guard([hold("a", "w1")]);
    const now = () => Object.fromEntries([...s.shown].sort());
    assert.deepEqual(now(), { "w1/Pause": "Held", "w1/UserRound": "2 accounts" });
    set([...s.host.list, { id: "c", workspaceId: "w2", status: "idle" }]);
    assert.deepEqual(now(), { "w1/Pause": "Held", "w1/UserRound": "2 accounts", "w2/UserRound": "Account 2" });
    set(change(s.host.list, "a", { workspaceId: "w2" }));
    assert.deepEqual(now(), { "w1/UserRound": "Account 2", "w2/Pause": "Held", "w2/UserRound": "2 accounts" });
    set(change(s.host.list, "a", { status: "closed" }));
    assert.deepEqual(now(), { "w1/UserRound": "Account 2", "w2/Pause": "Held", "w2/UserRound": "Account 2" });
    // The first row carries the one reading: when it leaves the screen the next one takes over.
    s.rows(["w2"]);
    set(s.host.list.filter((agent) => agent.id !== "c"));
    assert.deepEqual(now(), { "w2/Pause": "Held" });
    // A session the host no longer lists: the hold's own workspace.
    set(s.host.list.filter((agent) => agent.id !== "a"));
    s.rows(["w2", "w1"]);
    assert.deepEqual(now(), { "w1/Pause": "Held", "w1/UserRound": "Account 2" });
  });
}
