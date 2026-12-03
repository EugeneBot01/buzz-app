import { viewerMember } from "../relay/membership";
import {
  REPLY_CORRELATION_MS,
  type LocalAgentSource,
} from "../agents/local-activity";
import type { Communities } from "../communities/service";
import { communityDestination } from "../communities/destination";
import type { OpenTarget } from "../navigation/targets";
import type { IncomingListener } from "../relay/incoming";
import { relayPartition } from "../relay/partition";
import type { RelaySession } from "../relay/session";
import type { NotificationsService } from "./service";
import { messageNotificationText } from "./content";
import { channelAlertLevels } from "../../team/notifications/channel-levels";

const labels = {
  mention: "Mentions",
  direct: "Direct messages",
  thread: "Thread replies",
  channel: "Channel messages",
};
/** A local Solo run owns its completion feedback; its reply is not a mention alert. */
export function localSoloAgentReply(
  activity: LocalAgentSource | undefined,
  message: {
    channelId: string;
    messageId: string;
    authorId: string;
    workflowOwnerId?: string | undefined;
    createdAt: number;
  },
  scope?: string,
): "reply" | "pending" | undefined {
  const author = message.workflowOwnerId ?? message.authorId;
  const candidates =
    activity
      ?.work()
      .filter(
        (item) =>
          item.soloChat &&
          (!scope || item.scope === scope) &&
          item.channelId === message.channelId &&
          item.agent === author,
      ) ?? [];
  const now = Date.now();
  if (
    candidates.some((item) =>
      item.replyMessages?.some(
        (reply) =>
          reply.id === message.messageId &&
          now - reply.acknowledgedAt <= REPLY_CORRELATION_MS,
      ),
    )
  )
    return "reply";
  if (candidates.some((item) => item.publishing)) return "pending";
}
/** No new subscriptions: this first adapter covers only the selected community. */
export function notificationAuthorized(
  communities: Communities,
  target: OpenTarget,
) {
  if (!("scope" in target) || !target.scope) return true;
  const client = communities.snapshot();
  const scope = target.scope;
  if (
    client.viewer !== scope.viewer ||
    !client.memberships.some(
      (item) => communityDestination(item.id).url === scope.communityOrigin,
    )
  )
    return false;
  if (target.kind !== "conversation") return true;
  // Team: alerts also come from joined communities that are not selected.
  const selected =
    !!client.selected &&
    communityDestination(client.selected).url === scope.communityOrigin;
  const background = client.memberships.find(
    (item) => communityDestination(item.id).url === scope.communityOrigin,
  );
  const relay = selected
    ? communities.relay.snapshot()
    : background
      ? communities.open(background.id)?.snapshot()
      : undefined;
  if (!relay) return false;
  return (
    relay.status === "ready" &&
    relay.viewer === scope.viewer &&
    relay.session.channels
      .list()
      .channels.some(
        (channel) =>
          channel.id === target.channelId &&
          !channel.huddle &&
          !channel.metadataPending &&
          viewerMember(channel, scope.viewer),
      )
  );
}

export function bindMessageNotifications(
  notifications: NotificationsService,
  communities: Communities,
  localActivity?: LocalAgentSource,
  /** Team: a joined community watched in the background (not the selected
   * one). Quiet while it is selected; the selected binding covers it. */
  background?: Readonly<{ id: string; name: () => string }>,
) {
  const source = background ? communities.open(background.id) : undefined;
  if (background && !source) return () => {};
  let closed = false;
  let session: RelaySession | undefined;
  let identity = "";
  let generation = 0;
  let stopIncoming = () => {};
  let stopAccess = () => {};
  let stopSync = () => {};
  let stopPreferences = () => {};
  let stopActivity = () => {};
  const update = () => {
    const client = communities.snapshot();
    if (!background) void notifications.selectViewer(client.viewer);
    const relay = (source ?? communities.relay).snapshot();
    const origin = background
      ? client.selected === background.id
        ? undefined
        : communityDestination(background.id).url
      : client.selected
        ? communityDestination(client.selected).url
        : undefined;
    const next = `${client.viewer ?? ""}:${origin ?? ""}:${relay.status}`;
    if (session === relay.session && identity === next) return;
    generation++;
    stopIncoming();
    stopAccess();
    stopSync();
    stopPreferences();
    stopActivity();
    notifications.revalidate();
    session = relay.session;
    identity = next;
    if (
      closed ||
      relay.status !== "ready" ||
      !origin ||
      !client.viewer ||
      relay.viewer !== client.viewer
    )
      return;
    const viewer = client.viewer;
    channelAlertLevels.selectViewer(viewer);
    const owned = relay.session;
    const current = generation;
    const valid = () =>
      !closed &&
      generation === current &&
      (source ?? communities.relay).snapshot().session === owned;
    const receive: IncomingListener = (messages) => {
      for (const message of messages) {
        if (!valid()) return;
        const age = Date.now() - message.createdAt * 1000;
        // Coordination between agents never alerts people.
        if (age < -30000 || age > 120000 || message.audience) continue;
        const attention = owned.unread.attention(
          message.channelId,
          message.messageId,
        );
        // A reply whose conversation lookup is pending may become thread
        // attention; admission waits until the lookup decides it.
        // Team: in a channel set to All messages, any other new message alerts.
        const category =
          attention.category ??
          (attention.pending
            ? "thread"
            : allMessages(message.channelId, attention)
              ? "channel"
              : undefined);
        const soloReply =
          category === "mention"
            ? localSoloAgentReply(
                localActivity,
                message,
                relayPartition(origin, viewer),
              )
            : undefined;
        if (
          !category ||
          (attention.status !== "eligible" &&
            !attention.pending &&
            category !== "channel") ||
          soloReply === "reply"
        )
          continue;
        void notifications.admit(
          category,
          labels[category],
          {
            sourceKey: message.messageId,
            target: {
              version: 1,
              kind: "conversation",
              scope: { viewer, communityOrigin: origin },
              channelId: message.channelId,
              messageId: message.messageId,
              ...(attention.rootId ? { threadRootId: attention.rootId } : {}),
            },
          },
          valid,
          () => {
            if (!valid() || Date.now() - message.createdAt * 1000 > 120000)
              return false;
            if (category === "mention") {
              const current = localSoloAgentReply(
                localActivity,
                message,
                relayPartition(origin, viewer),
              );
              if (current === "reply") return false;
              if (current === "pending") return "wait";
            }
            const attention = owned.unread.attention(
              message.channelId,
              message.messageId,
            );
            const sync = owned.unread.sync();
            // Explicit mentions bypass channel mute, as in the legacy policy —
            // including p-tagged messages in DM channels, whose category is
            // "direct". Unknown preferences must not briefly release ordinary
            // alerts at startup; a display-only saved copy cannot cancel them.
            if (!attention.mentioned) {
              const preferences = owned.sidebarPreferences.snapshot();
              if (
                !preferences.cached &&
                preferences.data?.muted.includes(message.channelId)
              )
                return false;
              if (
                preferences.status !== "ready" &&
                preferences.status !== "unsupported"
              )
                return "wait";
            }
            const whileViewing =
              notifications.snapshot().preferences.notifyWhileViewing;
            if (category === "channel") {
              if (
                attention.category ||
                !allMessages(message.channelId, attention) ||
                (!whileViewing && attention.viewing)
              )
                return false;
            } else if (
              attention.status === "ineligible" ||
              (!attention.pending && attention.category !== category) ||
              (!whileViewing && attention.viewing)
            )
              return false;
            if (
              sync.status === "loading" ||
              sync.status === "error" ||
              (sync.capability !== "unsupported" &&
                sync.completeness === "unknown") ||
              attention.status === "unknown"
            )
              return "wait";
            // The open view's reading dwell can mark the row read before
            // presentation settles. With Notify while viewing, that read must
            // not cancel the alert; a read row no longer in view stays quiet.
            return attention.unread || (whileViewing && attention.viewing);
          },
          () =>
            withCommunity(
              background?.name(),
              messageNotificationText(
                message,
                category,
                owned.channels
                  .list()
                  .channels.find((item) => item.id === message.channelId),
                owned.profiles
                  .snapshot()
                  .get(message.workflowOwnerId ?? message.authorId),
                owned.names.resolve(
                  message.workflowOwnerId ?? message.authorId,
                  undefined,
                  owned.channels
                    .list()
                    .channels.find((item) => item.id === message.channelId)
                    ?.members ?? [],
                ),
              ),
            ),
        );
      }
    };
    // Team: a channel alerts on every message when its level is All messages.
    // Own messages, DMs, Huddle channels and unknown channels never do.
    const allMessages = (
      channelId: string,
      attention: ReturnType<typeof owned.unread.attention>,
    ) => {
      if (attention.status === "unknown" && !attention.unread) return false;
      if (attention.status === "ineligible" && !attention.unread) return false;
      const channel = owned.channels
        .list()
        .channels.find((item) => item.id === channelId);
      return (
        !!channel &&
        channel.channelType !== "dm" &&
        channel.channelType !== "system" &&
        !channel.huddle &&
        !!channel.members?.includes(viewer) &&
        channelAlertLevels.level(channelId) === "all"
      );
    };
    stopIncoming = owned.subscribeIncoming(receive);
    // Only reconsider retained live candidates; readiness is not an event source.
    stopSync = owned.unread.subscribeSync(() => notifications.revalidate());
    stopActivity =
      localActivity?.subscribeWork(() => notifications.revalidate()) ??
      (() => {});
    const preferencesChanged = () => {
      notifications.revalidate();
      if (owned.sidebarPreferences.snapshot().status === "idle")
        void owned.sidebarPreferences.ensure();
    };
    stopPreferences = owned.sidebarPreferences.subscribe(preferencesChanged);
    preferencesChanged();
    // App-global ownership: Channels may not be mounted. Start its shared
    // observation only after discovery, so an empty startup roster cannot
    // consume the unread owner's one-shot evidence repair.
    const accessChanged = () => {
      notifications.revalidate();
      if (
        owned.channels.list().status === "ready" &&
        owned.unread.sync().capability !== "unsupported"
      )
        void owned.unread.ensure();
    };
    stopAccess = owned.channels.subscribeList(accessChanged);
    accessChanged();
  };
  const stop = (source ?? communities.relay).subscribe(update);
  const stopCommunities = communities.subscribe(update);
  update();
  return () => {
    closed = true;
    generation++;
    stop();
    stopCommunities();
    stopIncoming();
    stopAccess();
    stopSync();
    stopPreferences();
    stopActivity();
  };
}

/** Team: a background community's alert says which community it came from. */
function withCommunity(
  name: string | undefined,
  text: ReturnType<typeof messageNotificationText>,
) {
  return name
    ? Object.freeze({ ...text, title: `${text.title} · ${name}` })
    : text;
}
