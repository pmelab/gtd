import { isLoopbackHost } from "../ui/index.js"
import type {
  DeviceSubscription,
  NotificationsAdapter,
  WorkspaceSettings,
} from "../workspace/index.js"
import type { AuditLog } from "./Audit.js"
import type { Store } from "./Store.js"

/** Who asks, for the audit line of a subscribe or an unsubscribe. */
interface PushCaller {
  readonly identity: string
  readonly endpoint: string
}

/** The adapter's devices, with the audit log and the endpoints the start line looks for. */
export const pushRoutes = (
  adapter: NotificationsAdapter,
  store: Store,
  audit: AuditLog,
  now: () => string,
) => {
  const written = (caller: PushCaller, action: "subscribe" | "unsubscribe"): void =>
    audit.write({ time: now(), ...caller, action, outcome: "accepted" })
  return {
    publicKey: async () => adapter.publicKey(),
    device: async (endpoint: string) => adapter.device(endpoint),
    subscribe: async (
      caller: PushCaller,
      subscription: DeviceSubscription["subscription"],
      kinds: readonly string[],
      platform?: string,
    ) => {
      await adapter.subscribe({
        subscription,
        kinds: kinds as DeviceSubscription["kinds"],
        login: caller.identity,
        ...(platform !== undefined ? { platform } : {}),
      })
      store.savePushed([...new Set([...store.pushed(), subscription.endpoint])])
      written(caller, "subscribe")
    },
    unsubscribe: async (caller: PushCaller, endpoint: string) => {
      await adapter.unsubscribe(endpoint)
      store.savePushed(store.pushed().filter((e) => e !== endpoint))
      written(caller, "unsubscribe")
    },
    problem: async (): Promise<string | null> => adapter.problem?.() ?? null,
    /** One notification to this device only; the failure is the answer, not a log line. */
    test: async (endpoint: string): Promise<{ ok: true } | { ok: false; message: string }> => {
      try {
        await adapter.publish({
          key: `test:${now()}`,
          kind: "note",
          title: "gtd test notification",
          body: "Push notifications reach this device.",
          url: undefined,
          priority: "default",
          endpoint,
        })
        return { ok: true }
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    },
    /** The start line: it shows only while no device is subscribed. */
    startLine: async (url: string): Promise<string> => {
      const problem = adapter.problem?.()
      if (problem !== undefined) return `notifications: off — ${problem}\n`
      for (const endpoint of store.pushed()) {
        if ((await adapter.device(endpoint)) !== undefined) return ""
      }
      return `notifications: turn on push in the dashboard at ${url}\n`
    },
  }
}

/** Where links sent out of the dashboard point: the configured public URL, or the served one. */
export const linkBase = (ui: WorkspaceSettings["ui"], url: string): string => ui?.publicUrl ?? url

/** The start line that says links lead nowhere off this machine. */
export const loopbackLine = (base: string): string =>
  isLoopbackHost(new URL(base).hostname.replace(/^\[|\]$/g, ""))
    ? `notifications: links point at the loopback address ${base} — set ui.publicUrl to the URL people open the dashboard at\n`
    : ""

/** Tells an adapter that wants it (`webPush()`, for its VAPID subject) the dashboard URL. */
export const announceUrl = (adapter: NotificationsAdapter, url: string): void => {
  ;(adapter as { serving?: (url: string) => void }).serving?.(url)
}

/** The configured notifications adapter, or the bundled one, after its `init`. */
export const startNotifications = async (
  settings: WorkspaceSettings,
  host: { readonly defaultNotifications: () => NotificationsAdapter },
  stateDirectory: string,
): Promise<NotificationsAdapter> => {
  const adapter = settings.adapters?.notifications ?? host.defaultNotifications()
  await adapter.init({ stateDirectory })
  return adapter
}
