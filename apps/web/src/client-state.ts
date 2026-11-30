export type ClientStorageStatus = "saved" | "saving" | "error";

const desktopState = window.mitangDesktop ? { ...window.mitangDesktop.getClientState() } : undefined;
const listeners = new Set<(status: ClientStorageStatus) => void>();
let status: ClientStorageStatus = "saved";
let queue: Promise<void> = Promise.resolve();

function publish(next: ClientStorageStatus): void {
  status = next;
  for (const listener of listeners) listener(next);
}

export function getClientStorageStatus(): ClientStorageStatus { return status; }
export function subscribeClientStorageStatus(listener: (status: ClientStorageStatus) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getClientValue(key: string): string | null {
  if (desktopState && key in desktopState) return desktopState[key] ?? null;
  try { return localStorage.getItem(key); } catch { return null; }
}

export function setClientValue(key: string, value: string): Promise<void> {
  publish("saving");
  const operation = queue.catch(() => undefined).then(async () => {
    if (desktopState) await window.mitangDesktop?.setClientState(key, value);
    else localStorage.setItem(key, value);
    if (desktopState) {
      if (value) desktopState[key] = value;
      else delete desktopState[key];
    }
  });
  queue = operation.catch(() => undefined);
  return operation.then(() => publish("saved"), (error: unknown) => {
    publish("error");
    void window.mitangDesktop?.diagnostic("client_storage_write_failed", { error: error instanceof Error ? error.message : String(error) });
    throw error;
  });
}

export function removeClientValue(key: string): Promise<void> { return setClientValue(key, ""); }
