// Per-session opt-in for "agent stopped working" browser notifications.
// Keyed by agent id (`host:instanceId`) and kept in localStorage.

const KEY = "omp.notify.idle";

export function readOptIns(storage: Pick<Storage, "getItem">): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEY) ?? "[]");
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === "string")
        : [],
    );
  } catch {
    return new Set();
  }
}

export function writeOptIns(
  storage: Pick<Storage, "setItem">,
  ids: Set<string>,
): void {
  storage.setItem(KEY, JSON.stringify([...ids]));
}

/** True when a state change should notify: active work ended in idle or a question. */
export function isNotifiable(before: string, now: string): boolean {
  return (
    (before === "working" || before === "compacting") &&
    (now === "idle" || now === "waiting")
  );
}

export async function showNotification(
  title: string,
  body: string,
  tag: string,
): Promise<void> {
  if (
    typeof Notification === "undefined" ||
    Notification.permission !== "granted"
  )
    return;
  const options = { body, tag, icon: "/icon-192.png" };
  // Android Chrome and installed PWAs only allow notifications via the worker.
  const reg = await navigator.serviceWorker
    ?.getRegistration()
    .catch(() => undefined);
  if (reg) await reg.showNotification(title, options);
  else new Notification(title, options);
}
