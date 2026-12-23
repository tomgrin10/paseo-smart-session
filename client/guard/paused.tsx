import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { cancelResumeRpc, dismissPauseRpc, moveNowRpc, resumeNowRpc, setProtectionRpc, statusRpc } from "../../shared/guard/contracts.ts";
import { moveWaitLine } from "../../shared/guard/hold.ts";
import { PAUSE_ACTIONS, governorNotice, heldLine, heldUntil, heldWhere, pauseOwnerNote, pausedLead, pausedSessions, pausePresentation } from "../../shared/guard/presentation.ts";
import { timestamp, type Pause } from "../../shared/guard/policy.ts";
import { formatDuration } from "../../shared/format.ts";
import { formatMoment } from "../../shared/forecast.ts";
import { Button, Card, CardRow, SectionHead, TextLink, text } from "../kit.tsx";
import { tabular, type Theme } from "../theme.ts";
import { publishGuard, type GuardStatus } from "./status.ts";

const providerName = (id: string) => (id === "claude" ? "Claude" : id === "codex" ? "Codex" : id);

/**
 * The overview's Paused sessions section: every pause on this host as times, when
 * each session's window resets and whether it continues by itself. Rows act only on
 * pauses this process governs; another governor's pauses are listed read-only.
 */
export function PausedSection({ theme, layout, host, navigation, status, shared: lead, now, openSettings }: Pick<PluginScreenProps, "theme" | "layout" | "host" | "navigation"> & {
  status: GuardStatus | null; shared: number | null; now: number; openSettings(): void;
}) {
  const c = theme.colors;
  const t = text(c);
  const compact = layout.compact;
  const toast = useToast();
  const read = useRpc(statusRpc);
  const cancel = useRpc(cancelResumeRpc);
  const resumeNow = useRpc(resumeNowRpc);
  const dismiss = useRpc(dismissPauseRpc);
  const moveNow = useRpc(moveNowRpc);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  // A waiting pause gets the same two actions as its chat card; only a stuck one is released.
  const act = async (pause: Pause, kind: "resume" | "dismiss" | "release" | "move") => {
    if (busy) return;
    setBusy(`${pause.agentId}:${kind}`);
    try {
      if (kind === "move") {
        // Move now says what happened (`move-now-says-what-happened`): its line is the toast, never a guess.
        const result = await moveNow({ agentId: pause.agentId, pauseId: pause.id });
        publishGuard(await read({ app: true }));
        if (result.outcome === "held" || result.outcome === "not-held") toast.error(result.detail);
        else toast.show(result.detail);
        return;
      }
      if (kind === "release") await cancel({ agentId: pause.agentId });
      else await (kind === "resume" ? resumeNow : dismiss)({ agentId: pause.agentId, pauseId: pause.id });
      publishGuard(await read({ app: true }));
      toast.show(kind === "resume" ? "Resumed · it no longer pauses at the limit" : kind === "dismiss" ? "Released · nothing was sent" : "Released");
    } catch (error) {
      // Move now says why it couldn't (no room, a pinned session, an older ZeroSub).
      toast.error(kind === "move" && error instanceof Error && error.message ? error.message : "Couldn't change this pause. Check the session and try again.");
    }
    finally { setBusy(null); }
  };

  const all = status ? pausedSessions(status.pauses) : [];
  const visible = status ? pausedSessions(status.pauses, query) : [];
  // Both plugins share one state file: when this one is not governing, the list is
  // the other plugin's (or a leftover), and its controls would only fail.
  const notice = status ? governorNotice(status) : null;
  const owner = status ? pauseOwnerNote(status) : null;
  const autoResume = status ? status.policy.enabled && status.policy.autoResume : false;
  // The overview's lead names the shared reset only for pauses governed here; the list
  // finds it itself otherwise, so rows never repeat a time the section already implies.
  const shared = lead ?? pausedLead(all, autoResume, now, String)?.shared ?? null;

  const row = (pause: Pause, i: number) => {
    const presentation = pausePresentation(pause, status!.policy, now);
    // A hold that moves before the reset ends at the move: its time and "Held for" say that, not the reset.
    const moveAt = pause.moveWait?.plan === "move" ? pause.moveWait.at : null;
    const until = moveAt ?? heldUntil(pause);
    const reset = timestamp(until);
    const stuck = pause.phase === "attention";
    // A row leads with what differs between rows, the session; its time only when it differs from the lead's.
    const ownTime = !stuck && !pause.demo && reset !== null && reset > now && (shared === null || Math.abs(reset - shared) >= 60_000) ? formatMoment(until!, now) : null;
    const after = stuck ? (pause.note ?? "It stopped before the pause was confirmed. Check it before continuing by hand.")
      : pause.demo ? "Test pause, waits for you"
        : reset === null ? "Waiting for the provider to report the reset"
          : reset > now ? (ownTime === null && shared !== null ? null : `${autoResume ? "Held" : "Resets"} for ${formatDuration(reset - now)}`)
            : moveAt ? null : `Reset was ${formatMoment(heldUntil(pause)!, now)} · waiting for a fresh reading`;
    // The lead says when a shared reset lands and what happens then; a row adds only what differs.
    const facts = [after, stuck ? null : heldWhere(pause), providerName(pause.provider), presentation.coverage.toLowerCase()].filter(Boolean).join(" · ");
    // Why it's still here when another account has room: its background work, and what happens about it.
    // `hold-says-why`: else what holds it and until when, its jobs and whether Move now has somewhere to go.
    const waits = stuck ? null : moveWaitLine(pause, now, (at) => formatMoment(at, now)) ?? (pause.demo ? null : heldLine(pause, (at) => formatMoment(at, now)));
    const actions = owner !== null ? null : pause.phase === "waiting" ? <>
      {(pause.moveWait && pause.moveWait.why !== "unsupported") || (!pause.moveWait && pause.roomElsewhere) ? <Button theme={theme} small compact={compact} icon={PAUSE_ACTIONS.moveNow.icon} title={busy === `${pause.agentId}:move` ? PAUSE_ACTIONS.moveNow.busy : PAUSE_ACTIONS.moveNow.label} disabled={busy !== null}
        accessibilityHint={PAUSE_ACTIONS.moveNow.hint} onPress={() => void act(pause, "move")} /> : null}
      <Button theme={theme} small compact={compact} icon={PAUSE_ACTIONS.resume.icon} title={busy === `${pause.agentId}:resume` ? PAUSE_ACTIONS.resume.busy : PAUSE_ACTIONS.resume.label} disabled={busy !== null}
        accessibilityHint={PAUSE_ACTIONS.resume.hint} onPress={() => void act(pause, "resume")} />
      <Button theme={theme} small compact={compact} kind="ghost" title={busy === `${pause.agentId}:dismiss` ? PAUSE_ACTIONS.dismiss.busy : PAUSE_ACTIONS.dismiss.label} disabled={busy !== null}
        accessibilityHint={PAUSE_ACTIONS.dismiss.hint} onPress={() => void act(pause, "dismiss")} />
    </> : stuck ? <Button theme={theme} small compact={compact} kind="ghost" title={busy === `${pause.agentId}:release` ? "Updating…" : presentation.actionLabel} disabled={busy !== null}
      accessibilityHint={presentation.actionHint} onPress={() => void act(pause, "release")} /> : null;
    const open = navigation ? <TextLink theme={theme} compact={compact} label="Open" onPress={() => navigation.openAgent({ agentId: pause.agentId, serverId: host.id })} /> : null;
    return <CardRow key={pause.id} theme={theme} first={i === 0 && !(notice && all.length > 0)} style={{ gap: compact ? 6 : 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name={stuck ? "TriangleAlert" : "Pause"} size={14} color={stuck ? c.statusDanger : c.statusWarning} />
        <Text numberOfLines={1} style={{ ...t.label, flexShrink: 1 }}>{presentation.title}</Text>
        {ownTime ? <Text style={{ ...t.label, ...tabular }}>{ownTime}</Text> : null}
        <View style={{ flex: 1, minWidth: 8 }} />
        {compact ? open : <>{open}{actions}</>}
      </View>
      {waits ? <Text style={{ ...t.meta, color: c.foreground, paddingLeft: 22 }}>{waits}</Text> : null}
      <Text style={{ ...t.meta, color: stuck ? c.statusDanger : c.foregroundMuted, paddingLeft: 22 }}>{facts}</Text>
      {compact && actions ? <View style={{ flexDirection: "row", gap: 6, paddingLeft: 22 }}>{actions}</View> : null}
    </CardRow>;
  };

  const attention = visible.filter((p) => p.phase === "attention");
  const waiting = visible.filter((p) => p.phase !== "attention");
  return <View style={{ gap: 8 }}>
    <SectionHead theme={theme} title="Held sessions" count={all.length || undefined} />
    {all.length > 5 || query !== "" ? <TextInput value={query} onChangeText={setQuery} placeholder="Find a paused session by title or provider" placeholderTextColor={c.foregroundMuted} accessibilityLabel="Find a paused session"
      style={{ minHeight: compact ? 44 : 34, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, color: c.foreground, fontSize: 13 }} /> : null}
    {status && all.length === 0 ? <Card theme={theme}><CardRow theme={theme} first style={{ gap: 4, paddingVertical: 16 }}>
      <Text style={t.label}>Nothing is waiting for a reset</Text>
      <Text style={t.meta}>{notice ? notice.title + "." : `When a session reaches ${status.policy.thresholdPct}% of its session window, it pauses here and ${status.policy.autoResume ? "continues in the same conversation after the reset" : "waits for you after the reset"}.`}</Text>
    </CardRow></Card> : null}
    {status && all.length > 0 && visible.length === 0 ? <Text style={t.meta}>No paused session matches that.</Text> : null}
    {visible.length > 0 ? <Card theme={theme}>
      {notice ? <CardRow theme={theme} first style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="CirclePause" size={14} color={c.foregroundMuted} />
        <Text style={{ ...t.meta, flex: 1 }}>{`${notice.title}. ${status?.governor === "off" && owner ? owner : notice.hint}`}</Text>
      </CardRow> : null}
      {[...attention, ...waiting].map(row)}
    </Card> : null}
  </View>;
}

/** Sessions changed from the default, with the way back. Read-only unless this process governs. */
export function Exceptions({ theme, layout, status, titleOf }: { theme: Theme; layout: { compact: boolean }; status: GuardStatus; titleOf(agentId: string): string }) {
  const c = theme.colors;
  const t = text(c);
  const write = useRpc(setProtectionRpc);
  const read = useRpc(statusRpc);
  const toast = useToast();
  const entries = Object.entries(status.overrides);
  if (entries.length === 0) return null;
  const canAct = status.governor === "active";
  const reset = async (agentId: string) => {
    try { await write({ agentId, enabled: null, source: "overview-use-default" }); publishGuard(await read({ app: true })); toast.show("Back to your default"); }
    catch { toast.error("Couldn't change that session. Try again."); }
  };
  return <View style={{ gap: 2, paddingLeft: 25 }}>
    <Text style={t.small}>{entries.length === 1 ? "One session differs from your default" : `${entries.length} sessions differ from your default`}</Text>
    {entries.map(([agentId, on]) => <View key={agentId} style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: layout.compact ? 44 : 24 }}>
      <Text numberOfLines={1} style={{ ...t.meta, flex: 1, color: c.foreground }}>{titleOf(agentId)}</Text>
      <Text style={t.meta}>{on ? "Pauses" : "Doesn't pause"}</Text>
      {canAct ? <TextLink theme={theme} compact={layout.compact} icon="RotateCcw" label="Use default" onPress={() => void reset(agentId)} /> : null}
    </View>)}
  </View>;
}
