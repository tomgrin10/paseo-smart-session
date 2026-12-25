import { createElement, Fragment, useEffect, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRpc, type PluginButtonContentProps, type PluginClientContext } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";

import { formatClock, formatCompactTokens, formatDuration, formatRelative } from "../shared/format";
import { linesSentence, linesSummary, outlookSentence } from "../shared/compact-lines";
import { contextOutlook } from "../shared/forecast";
import { compactionLine, listCompactions, setEnrolment, setSessionLines } from "../shared/governor";
import { cancelResumeRpc, dismissPauseRpc, resumeNowRpc, setProtectionRpc, statusRpc } from "../shared/guard/contracts";
import { PAUSE_ACTIONS, THEN, THERE, actionNote, governorNotice, heldOn, heldUntil, heldWhere, heldWork, pausePresentation } from "../shared/guard/presentation";
import { contextStatus, getSettings } from "../shared/smart-session";
import { linesFor, ownLinesProblem } from "../shared/session-lines.mjs";
import { DEFAULT_THRESHOLDS } from "../shared/thresholds";
import type { UsageReader } from "./agents";
import { Meter, Ring, toneFill } from "./charts";
import { governedPause, guardSnapshot, publishGuard, resumeMoment, sessionProtection, subscribeGuard } from "./guard/status";
import { Button, Switch, TextLink, errorText, text, useNow } from "./kit";
import { linesOf, noteEnrolment, noteOwnLines, ownOf, pillSnapshot, subscribePills } from "./pill-store";
import { tabular, toneColor } from "./theme";
import { SETTINGS_SCREEN } from "./screens";
import { hasSubscriptions, subscribeSubscriptions, subscriptionsSnapshot } from "./subscriptions";
import { atTheLimit, sessionWindow, showsMainChip, subscriptionState, weeklyWindow } from "../shared/subscriptions";
import { hostPopoversAreRawCanvas, popoverCanvas } from "./popover-canvas/index";

/** The popover pads itself, so the canvas only adds what it lacks: a scroller. */
const OWN_PADDING = { padding: 0, gap: 0 } as const;

/** The pill's popover: a pause when there is one, this session's context and both of its switches. */
export function makeContextPopover(client: PluginClientContext, agents: UsageReader) {
  // Paseo 0.20 stopped scrolling popover bodies (getpaseo/paseo#12088): there the canvas scrolls a tall body (a pause
  // with its notes, say) instead of clipping it. Older Paseo passes it through to the host's own scroller.
  const Canvas = popoverCanvas({ createElement, Fragment, View, ScrollView }, hostPopoversAreRawCanvas(client));
  return function ContextPopover({ theme, layout, close, ...rest }: PluginButtonContentProps) {
    const agentId = rest.context === "agent" ? rest.agentId : "";
    const c = theme.colors;
    const t = text(c);
    const now = useNow(15_000);
    const pills = useSyncExternalStore(subscribePills, pillSnapshot, pillSnapshot);
    const guard = useSyncExternalStore(subscribeGuard, guardSnapshot, guardSnapshot);
    const subs = useSyncExternalStore(subscribeSubscriptions, subscriptionsSnapshot, subscriptionsSnapshot);
    useSyncExternalStore(agents.subscribe, agents.version, agents.version);
    // Opening the popover is a moment to read this session's context afresh (where it isn't live already).
    useEffect(() => agents.refresh?.(agentId), [agentId]);
    const readContext = useRpc(contextStatus);
    const readCompactions = useRpc(listCompactions);
    const writeEnrolment = useRpc(setEnrolment);
    const writeLines = useRpc(setSessionLines);
    const readGuard = useRpc(statusRpc);
    const writeProtection = useRpc(setProtectionRpc);
    const cancelResume = useRpc(cancelResumeRpc);
    const resumeNow = useRpc(resumeNowRpc);
    const dismissPause = useRpc(dismissPauseRpc);
    const [saving, setSaving] = useState<"compact" | "lines" | "protect" | "release" | "resume" | "dismiss" | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    /** The two lines while they are being changed; `now` null follows the first. */
    const [draft, setDraft] = useState<{ compact: string; now: string | null } | null>(null);
    const detail = useQuery({ queryKey: ["smart-session", "context", agentId], queryFn: () => readContext({ agentId }), refetchInterval: 30_000 });
    const readSettings = useRpc(getSettings);
    // Shared with the overview's query: one read serves both.
    const settingsQuery = useQuery({ queryKey: ["smart-session", "settings"], queryFn: () => readSettings({}), staleTime: 60_000 });
    const compactions = useQuery({ queryKey: ["smart-session", "compactions", agentId], queryFn: () => readCompactions({ agentId }), refetchInterval: 30_000 });

    const agent = agents.usage(agentId);
    const row = detail.data?.agents[0];
    const used = agent?.usedTokens ?? row?.usedTokens ?? null;
    const max = agent?.maxTokens ?? row?.maxTokens ?? null;
    const compactOn = pills.compactOn;
    const enrolled = compactOn && pills.enrolled.has(agentId);
    const compact = layout.compact;
    const pause = governedPause(guard, agentId);
    const protection = sessionProtection(guard, agentId);

    async function run(kind: "compact" | "lines" | "protect" | "release" | "resume" | "dismiss", work: () => Promise<void>) {
      setSaving(kind); setProblem(null);
      try {
        await work();
      } catch (error) {
        setProblem(errorText(error));
      } finally {
        setSaving(null);
      }
    }
    const toggleCompact = (next: boolean) => run("compact", async () => {
      const { agent: saved } = await writeEnrolment({ agentId, enrolled: next });
      noteEnrolment(saved.agentId, saved.enrolled);
    });
    // Back to the default is the same as no override, so the switch never leaves a redundant one.
    const setProtected = (next: boolean | null, source: "popover-switch" | "popover-use-default") => run("protect", async () => {
      const enabled = protection.kind === "on" && next === protection.byDefault ? null : next;
      await writeProtection({ agentId, enabled, source });
      publishGuard(await readGuard({}));
    });
    // A stuck pause can only be released; a waiting one gets the same two actions as its chat card.
    // Done acting on the pause: close. Left open, the protection row ("Use default", the switch)
    // takes the buttons' place in the same spot, so a second click on a slow Resume now turned
    // pausing straight back on (the likely cause of a re-hold seen on 2026-11-12).
    const release = () => run("release", async () => {
      await cancelResume({ agentId });
      close();
      publishGuard(await readGuard({}));
    });
    const settle = (kind: "resume" | "dismiss", pauseId: string) => run(kind, async () => {
      await (kind === "resume" ? resumeNow : dismissPause)({ agentId, pauseId });
      close();
      publishGuard(await readGuard({}));
    });
    const openOverview = (focus?: string) => { close(); client.openScreen({ screenId: "overview", params: focus ? { focus } : undefined }); };
    const openSettings = () => { close(); client.openSettings(SETTINGS_SCREEN); };

    const head = (() => {
      if (used === null || max === null) return null;
      const { compact: compactAtPct, now: nowAtPct } = linesOf(pills, agentId, max);
      return { compactAtPct, nowAtPct, outlook: contextOutlook({ usedTokens: used, maxTokens: max, compactAtPct, compactNowAtPct: nowAtPct, growthTokensPerHour: row?.growthTokensPerHour ?? null }) };
    })();
    const sentence = head === null
      ? { line: "No context reading yet. A session reports one after its first turn.", tone: "default" as const }
      : outlookSentence(head.outlook, { enrolled, compactOn, growthPerHour: row?.growthTokensPerHour ?? null });
    // One Smart Session queued and never sent (the session got busy first, or its lines were raised) is not a compaction: the one before it
    // stays the last one.
    const latest = compactions.data?.items.find((item) => !((item.origin === "idle-cache" || item.origin === "last-resort") && item.state === "cancelled"));
    const state = row?.stateWrittenAt ?? null;
    const facts: [string, string][] = [
      ["Task state", state === null ? (row === undefined ? "…" : "Not written yet") : `Saved ${formatRelative(state, now)}`],
      ["Last compaction", compactions.data === undefined ? "…" : compactionLine(latest, now)],
    ];
    // Under ZeroSub with several subscriptions: which one this session runs on, and what happens at its limit.
    const account = (() => {
      if (!hasSubscriptions(subs)) return null;
      const own = subs.accounts.find((a) => a.id === subs.agents[agentId]);
      if (!own || subs.accounts.filter((a) => a.family === own.family).length < 2) return null;
      const pct = (w: { pct: number; resetsAt: string | null } | null) => w === null ? null : w.resetsAt !== null && Date.parse(w.resetsAt) <= now ? 0 : Math.round(w.pct);
      const s5 = pct(sessionWindow(own));
      const week = pct(weeklyWindow(own));
      const state = subscriptionState(own, now);
      const windows = [s5 === null ? null : `5h ${s5}%`, week === null ? null : `week ${week}%`].filter(Boolean).join(" · ");
      // The main account is always named as such: "Main", or "Alice (Main)" when it has a name of its own.
      const name = showsMainChip(own) ? `${own.name} (Main)` : own.name;
      const value = [name, state.kind === "room" ? windows : state.label].filter(Boolean).join(" · ");
      const next = atTheLimit(subs.accounts, own.id, now, { autoSwitch: subs.autoSwitch, protectedHere: protection.kind === "on" && protection.protected });
      // A session off the publish target: its pages still go out as the target (publishing as the main account).
      const settings = settingsQuery.data?.settings;
      const claude = subs.accounts.filter((a) => a.family === "claude");
      const target = own.family === "claude" && settings?.publishAsMain ? claude.find((a) => a.id === settings.publishAsAccount) ?? claude.find((a) => a.kind === "main") : undefined;
      const publish = target && target.id !== own.id ? `Publish as ${showsMainChip(target) ? `${target.name} (Main)` : target.name}` : null;
      return { value, next, publish, tone: state.kind === "limit" ? "danger" as const : null };
    })();
    if (account) facts.push(["Subscription", account.value]);
    if (account?.publish) facts.push(["Artifacts", account.publish]);
    const ringColor = head === null ? c.foregroundMuted : head.outlook.tone !== "default" ? toneFill(c, head.outlook.tone) : enrolled ? c.foreground : c.foregroundMuted;
    const part = { gap: 6, paddingTop: 10, borderTopWidth: 1, borderTopColor: c.border } as const;

    // The loud state: what happened, when it comes back, and the one way to let it go.
    const pausePart = (() => {
      if (pause === undefined || guard === null) return null;
      const look = pausePresentation(pause, guard.policy, now);
      const stuck = pause.phase === "attention";
      const reset = resumeMoment(pause);
      const auto = guard.policy.enabled && guard.policy.autoResume;
      const work = heldWork(pause);
      const held = auto || work === "idle";
      const moment = stuck ? "Needs a look" : pause.demo ? "Test pause" : reset === null ? "Held · reset time unknown" : reset <= now ? "Held · reset due" : `${held ? "Held until" : "Resets"} ${formatClock(heldUntil(pause))}`;
      // The moment says when; this line says what happens then, and what the hold covers.
      const after = stuck ? (pause.note ?? "It stopped before the pause was confirmed. Check it before continuing by hand.")
        : pause.demo ? "a test pause that waits for you"
          : reset === null ? "Waiting for the provider to report the reset"
            : reset <= now ? "Waiting for a fresh usage reading"
              : [`in ${formatDuration(reset - now)}`, heldWhere(pause), work === "idle" ? "no turn runs before then" : held ? (heldOn(pause)?.moves ? THERE[work] : THEN[work]) : "continue it by hand"].filter(Boolean).join(" · ");
      const tone = stuck ? c.statusDanger : c.statusWarning;
      // "your message runs then" already says a message waits, and "no turn runs before then"
      // that nothing runs: coverage would only repeat them.
      const meta = [after, work === "message" || work === "idle" ? null : look.coverage.toLowerCase()].filter(Boolean).join(" · ");
      const waiting = pause.phase === "waiting";
      return <View style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name={stuck ? "TriangleAlert" : "Pause"} size={18} color={tone} />
          <Text style={{ color: c.foreground, fontSize: 20, lineHeight: 26, fontWeight: "600", flexShrink: 1, ...tabular }}>{moment}</Text>
        </View>
        <Text style={{ ...t.meta, color: stuck ? c.statusDanger : c.foregroundMuted }}>{meta}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          {waiting ? <>
            <Button theme={theme} small compact={compact} icon={PAUSE_ACTIONS.resume.icon} title={saving === "resume" ? PAUSE_ACTIONS.resume.busy : PAUSE_ACTIONS.resume.label} disabled={saving !== null}
              accessibilityHint={PAUSE_ACTIONS.resume.hint} onPress={() => void settle("resume", pause.id)} />
            <Button theme={theme} small compact={compact} kind="ghost" title={saving === "dismiss" ? PAUSE_ACTIONS.dismiss.busy : PAUSE_ACTIONS.dismiss.label} disabled={saving !== null}
              accessibilityHint={PAUSE_ACTIONS.dismiss.hint} onPress={() => void settle("dismiss", pause.id)} />
          </> : stuck ? <Button theme={theme} small compact={compact} title={saving === "release" ? "Updating…" : look.actionLabel} disabled={saving !== null}
            accessibilityHint={look.actionHint} onPress={() => void release()} /> : null}
          <View style={{ flex: 1 }} />
          <TextLink theme={theme} compact={compact} label="All held sessions" onPress={() => openOverview("paused")} />
        </View>
        {waiting ? <Text style={t.small}>{actionNote(pause)}</Text> : null}
      </View>;
    })();

    const protectionPart = (() => {
      if (pause !== undefined) return null;
      if (protection.kind === "unknown") return null;
      if (protection.kind === "on") {
        const meta = protection.protected
          ? `Held at ${protection.thresholdPct}% until the reset, ${protection.autoResume ? "then continues" : "then you continue it"}`
          : "Off for this session · at the limit the provider refuses work and nothing continues it";
        const source = protection.override === null ? (protection.byDefault ? "Your default" : "Your default is off") : "Changed for this session";
        return <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={t.label}>Pause at the limit (Session Guard)</Text>
            <Text style={t.meta}>{meta}</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <Text style={t.small}>{source}</Text>
              {protection.override !== null ? <TextLink theme={theme} compact={compact} icon="RotateCcw" label="Use default" onPress={() => void setProtected(null, "popover-use-default")} /> : null}
            </View>
          </View>
          <Switch theme={theme} label="Pause this session at the limit" hideLabel value={protection.protected} disabled={saving !== null} compact={compact} onChange={(next) => void setProtected(next, "popover-switch")} />
        </View>;
      }
      // Not running here: one calm line, and where to change it.
      const line = protection.kind === "off" ? "Pause at the limit (Session Guard) is off on this host"
        : protection.kind === "elsewhere" ? (protection.standalone ? "The standalone Session Guard plugin handles pausing at the limit here" : "Another process runs Session Guard here")
          : `${governorNotice(guard!)?.title ?? "Pause at the limit isn't running"} (Session Guard)`;
      return <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="CirclePause" size={13} color={c.foregroundMuted} />
        <Text style={{ ...t.meta, flex: 1 }}>{line}</Text>
        {protection.kind === "off" ? <TextLink theme={theme} compact={compact} icon="Settings" label="Turn on" onPress={openSettings} /> : null}
      </View>;
    })();

    // Smart Compact's two lines for this session, changed here for this one alone. Its hooks are Claude Code's, so a
    // session of another provider is never asked.
    const asksHere = row === undefined || row.provider.startsWith("claude");
    const lines = max === null ? null : linesOf(pills, agentId, max);
    const compactMeta = !enrolled ? "Never asked to compact. The agent can still request it."
      : !asksHere ? "Asks Claude sessions only. This agent can still request it."
        : lines === null ? "Asked at the end of a turn, then mid-turn." : linesSentence(lines, row?.managed === true);
    const linesPart = (() => {
      if (!enrolled || !asksHere || lines === null || max === null) return null;
      const own = ownOf(pills, agentId);
      const settled = { thresholds: pills.thresholds ?? DEFAULT_THRESHOLDS, hardLimitPct: pills.hardLimitPct, maxTokens: max };
      const defaults = linesFor(settled);
      const save = (next: { compact: number; now: number | null } | null) => run("lines", async () => {
        const saved = await writeLines({ agentId, compact: next?.compact ?? null, now: next?.now ?? null });
        noteOwnLines(agentId, saved.own);
        setDraft(null);
        void detail.refetch();
      });
      const source = <View style={{ flexDirection: "row", alignItems: "center", columnGap: 12, flexWrap: "wrap" }}>
        <Text style={t.small}>{own === null ? "Your default" : "Changed for this session"}</Text>
        <TextLink theme={theme} compact={compact} icon="Pencil" label="Change" onPress={() => { setProblem(null); setDraft({ compact: String(lines.compact), now: own?.now == null ? null : String(lines.now) }); }} />
        {own === null ? null : <TextLink theme={theme} compact={compact} icon="RotateCcw" label="Use default" onPress={() => void save(null)} />}
      </View>;
      if (draft === null) return { source, editor: null };
      const number = (value: string) => (/^\d{1,2}$/.test(value.trim()) ? Number(value) : Number.NaN);
      const wanted = { compact: number(draft.compact), now: draft.now === null ? null : number(draft.now) };
      const wrong = ownLinesProblem(wanted, lines.hard);
      // The mid-turn line as it will be: it moves along until it is typed over.
      const follows = ownLinesProblem({ compact: wanted.compact }, lines.hard) !== null ? "" : String(linesFor({ ...settled, own: { compact: wanted.compact, now: null } }).now);
      const asDefault = wanted.compact === defaults.compact && (wanted.now === null || wanted.now === defaults.now);
      const submit = () => { if (wrong === null && saving === null) void save(asDefault ? null : wanted); };
      const field = (label: string, value: string, onChangeText: (value: string) => void) => <View style={{ flex: 1, gap: 4 }}>
        <Text style={t.small}>{label}</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <TextInput value={value} onChangeText={onChangeText} onSubmitEditing={submit} keyboardType="number-pad" inputMode="numeric" maxLength={2} selectTextOnFocus editable={saving === null} accessibilityLabel={`${label}, percent`}
            style={{ flex: 1, minWidth: 0, height: compact ? 44 : 32, paddingHorizontal: 10, paddingVertical: 0, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, color: c.foreground, fontSize: compact ? 16 : 13, ...tabular }} />
          <Text style={t.meta}>%</Text>
        </View>
      </View>;
      // The form stands in for the sentence and its source: the numbers are in the head above, and Save stays in view.
      return { source: null, editor: <View style={{ gap: 8, paddingTop: 4 }}>
        <View style={{ flexDirection: "row", gap: 12 }}>
          {field("End of turn", draft.compact, (value) => setDraft({ ...draft, compact: value }))}
          {field("Mid-turn", draft.now ?? follows, (value) => setDraft({ ...draft, now: value }))}
        </View>
        <Text accessibilityRole={wrong === null ? undefined : "alert"} style={{ ...t.small, color: wrong === null ? c.foregroundMuted : c.statusDanger }}>
          {wrong ?? (draft.now === null ? "Mid-turn moves along until you change it. Only this session." : "Only this session.")}
        </Text>
        <View style={{ flexDirection: "row", gap: 6 }}>
          <Button theme={theme} small compact={compact} kind="primary" title={saving === "lines" ? "Saving…" : "Save"} disabled={wrong !== null || saving !== null} onPress={submit} />
          <Button theme={theme} small compact={compact} kind="ghost" title="Cancel" disabled={saving !== null} onPress={() => { setDraft(null); setProblem(null); }} />
        </View>
      </View> };
    })();

    return <Canvas contentStyle={OWN_PADDING}><View style={{ width: compact ? "100%" : 340, padding: compact ? 16 : 14, paddingTop: compact ? 4 : 14, gap: 12 }}>
      {pausePart}
      <View style={[{ gap: 12 }, pausePart === null ? null : part]}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Ring size={pausePart === null ? 40 : 28} color={ringColor} fraction={head === null ? 0 : head.outlook.pct / 100} mark={head === null || !enrolled ? null : head.compactAtPct / 100} upper={head === null ? null : head.nowAtPct / 100} />
          <View style={{ flex: 1, gap: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
              <Text style={{ color: c.foreground, fontSize: pausePart === null ? 22 : 15, lineHeight: pausePart === null ? 28 : 20, fontWeight: "600", ...tabular }}>{head === null ? "—" : `${Math.round(head.outlook.pct)}%`}</Text>
              <Text style={t.meta}>{max === null ? "context" : `of ${formatCompactTokens(max)} context`}</Text>
            </View>
            <Text style={t.meta}>{head === null || used === null ? "Waiting for a reading" : `${formatCompactTokens(used)} tokens · ${linesSummary(head.compactAtPct, head.nowAtPct)}`}</Text>
          </View>
        </View>
        {head === null || pausePart !== null ? null : <Meter theme={theme} pct={head.outlook.pct} tone={head.outlook.tone} mark={head.compactAtPct} upper={head.nowAtPct} height={6} label={`Context ${Math.round(head.outlook.pct)}% full. Smart Compact ${linesSummary(head.compactAtPct, head.nowAtPct)}`} />}
        {pausePart !== null ? null : <Text style={{ ...t.body, color: sentence.tone === "default" ? c.foreground : toneColor(c, sentence.tone) }}>{sentence.line}</Text>}
      </View>
      {pausePart !== null ? null : <View style={part}>
        {facts.map(([label, value]) => <View key={label} style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", gap: 12 }}>
            <Text style={{ ...t.meta, width: 112 }}>{label}</Text>
            <Text style={{ ...t.meta, flex: 1, color: label === "Subscription" && account?.tone ? toneColor(c, account.tone) : c.foreground, ...tabular }}>{value}</Text>
          </View>
          {/* What happens at this subscription's limit, right under it. */}
          {label === "Subscription" && account && account.next.text ? <Text style={{ ...t.meta, paddingLeft: 124, color: account.next.tone === "default" ? c.foregroundMuted : toneColor(c, account.next.tone) }}>{account.next.text}</Text> : null}
        </View>)}
      </View>}
      <View style={{ ...part, gap: 12 }}>
        {compactOn ? <View style={{ gap: compact ? 0 : 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={t.label}>Smart Compact</Text>
              {linesPart?.editor ? null : <Text style={t.meta}>{compactMeta}</Text>}
            </View>
            <Switch theme={theme} label="Smart Compact for this session" hideLabel value={enrolled} disabled={saving !== null} compact={compact} onChange={(next) => void toggleCompact(next)} />
          </View>
          {linesPart?.source ?? null}
          {linesPart?.editor ?? null}
        </View> : <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="FoldVertical" size={13} color={c.foregroundMuted} />
          <Text style={{ ...t.meta, flex: 1 }}>Smart Compact is off on this host</Text>
        </View>}
        {protectionPart}
      </View>
      {problem ? <Text accessibilityRole="alert" style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
        <TextLink theme={theme} compact={compact} label="Plan usage and every session" onPress={() => openOverview()} />
        <View style={{ flex: 1 }} />
        <TextLink theme={theme} compact={compact} icon="Settings" label="Settings" onPress={openSettings} />
      </View>
    </View></Canvas>;
  };
}
