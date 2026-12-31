import type { WsTypingClientMessage, WsTypingEvent } from "@gram/api-client";

export const TYPING_THROTTLE_MS = 3000;
export const TYPING_IDLE_MS = 5000;
export const TYPING_EXPIRY_MS = 6000;
export const TYPING_SETTINGS_EVENT = "gram:typing-indicators-changed";

export function typingLabel(
  accounts: readonly string[],
  nameFor: (account: string) => string,
): string {
  if (accounts.length === 0) return "";
  if (accounts.length === 1) return `${nameFor(accounts[0]!)} is typing…`;
  if (accounts.length === 2) {
    return `${nameFor(accounts[0]!)} and ${nameFor(accounts[1]!)} are typing`;
  }
  return "Several people are typing";
}

interface Outgoing {
  lastStart: number | null;
  active: boolean;
  idle: ReturnType<typeof setTimeout> | null;
  trailing: ReturnType<typeof setTimeout> | null;
}

export interface TypingTransport {
  topicFor: (threadKey: string) => string | null;
  send: (message: WsTypingClientMessage) => boolean;
  loadSetting: () => Promise<boolean>;
}

const EMPTY: readonly string[] = Object.freeze([]);

export class TypingIndicators {
  private enabled = false;
  private disposed = false;
  private readonly outgoing = new Map<string, Outgoing>();
  private readonly incoming = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();
  private readonly snapshots = new Map<string, readonly string[]>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private settingsRequest = 0;
  private lastSettingsLoad = 0;
  private loadingSettings: Promise<void> | null = null;

  constructor(
    readonly accountId: string,
    private readonly transport: TypingTransport,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.settingsRequest += 1;
    this.loadingSettings = null;
    this.applyEnabled(enabled);
  }

  private applyEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.clearAll();
    this.emit();
  }

  refreshSetting(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.loadingSettings) return this.loadingSettings;
    const now = Date.now();
    if (!force && now - this.lastSettingsLoad < 15000) return Promise.resolve();
    this.lastSettingsLoad = now;
    const request = ++this.settingsRequest;
    const pending = this.transport
      .loadSetting()
      .then((enabled) => {
        if (!this.disposed && request === this.settingsRequest && enabled !== this.enabled) {
          this.applyEnabled(enabled);
        }
      })
      .catch(() => {
        // Keep the last known value; the initial value is disabled.
      })
      .finally(() => {
        if (this.loadingSettings === pending) this.loadingSettings = null;
      });
    this.loadingSettings = pending;
    return pending;
  }

  private transmit(topicId: string, state: "start" | "stop"): boolean {
    return this.transport.send({ type: "typing", topicId, state });
  }

  input(threadKey: string, text: string): void {
    if (this.disposed) return;
    if (!this.enabled) {
      void this.refreshSetting();
      return;
    }
    void this.refreshSetting();
    const topicId = this.transport.topicFor(threadKey);
    if (!topicId) return;
    if (!text.trim()) {
      this.stop(threadKey);
      return;
    }
    let state = this.outgoing.get(topicId);
    if (!state) {
      state = { lastStart: null, active: false, idle: null, trailing: null };
      this.outgoing.set(topicId, state);
    }
    const current = state;
    const now = Date.now();
    const elapsed = current.lastStart === null ? Infinity : now - current.lastStart;
    if (elapsed >= TYPING_THROTTLE_MS) {
      if (this.transmit(topicId, "start")) {
        current.lastStart = now;
        current.active = true;
      }
    } else if (!current.active && !current.trailing) {
      // Resume after a stop once the server's throttle window allows another start.
      current.trailing = setTimeout(() => {
        current.trailing = null;
        if (this.disposed || !this.enabled) return;
        if (this.transmit(topicId, "start")) {
          current.lastStart = Date.now();
          current.active = true;
        }
      }, TYPING_THROTTLE_MS - elapsed);
    }
    if (current.idle) clearTimeout(current.idle);
    current.idle = setTimeout(() => this.stopTopic(topicId), TYPING_IDLE_MS);
  }

  stop(threadKey: string): void {
    const topicId = this.transport.topicFor(threadKey);
    if (topicId) this.stopTopic(topicId);
  }

  private stopTopic(topicId: string): void {
    const state = this.outgoing.get(topicId);
    if (!state) return;
    if (state.idle) clearTimeout(state.idle);
    if (state.trailing) clearTimeout(state.trailing);
    state.idle = null;
    state.trailing = null;
    if (state.active && this.enabled) this.transmit(topicId, "stop");
    state.active = false;
    // Keep the throttle timestamp; prune old inactive entries on later stops.
    const now = Date.now();
    for (const [key, entry] of this.outgoing) {
      if (
        !entry.active &&
        !entry.idle &&
        !entry.trailing &&
        (entry.lastStart === null || now - entry.lastStart >= TYPING_THROTTLE_MS)
      ) {
        this.outgoing.delete(key);
      }
    }
  }

  receive(event: WsTypingEvent): void {
    if (this.disposed || event.account === this.accountId) return;
    if (!this.enabled) {
      void this.refreshSetting();
      return;
    }
    void this.refreshSetting();
    if (event.state === "stop") {
      this.remove(event.topicId, event.account);
      return;
    }
    let users = this.incoming.get(event.topicId);
    if (!users) {
      users = new Map();
      this.incoming.set(event.topicId, users);
    }
    const existing = users.get(event.account);
    if (existing) clearTimeout(existing);
    users.set(
      event.account,
      setTimeout(() => this.remove(event.topicId, event.account), TYPING_EXPIRY_MS),
    );
    this.snapshots.set(event.topicId, [...users.keys()]);
    this.emit();
  }

  remove(topicId: string, account: string): void {
    const users = this.incoming.get(topicId);
    if (!users?.has(account)) return;
    clearTimeout(users.get(account)!);
    users.delete(account);
    if (users.size === 0) {
      this.incoming.delete(topicId);
      this.snapshots.delete(topicId);
    } else {
      this.snapshots.set(topicId, [...users.keys()]);
    }
    this.emit();
  }

  get(threadKey: string): readonly string[] {
    if (!this.enabled || this.disposed) return EMPTY;
    const topicId = this.transport.topicFor(threadKey);
    return (topicId && this.snapshots.get(topicId)) || EMPTY;
  }

  private clearAll(): void {
    for (const state of this.outgoing.values()) {
      if (state.idle) clearTimeout(state.idle);
      if (state.trailing) clearTimeout(state.trailing);
    }
    for (const users of this.incoming.values()) {
      for (const timer of users.values()) clearTimeout(timer);
    }
    this.outgoing.clear();
    this.incoming.clear();
    this.snapshots.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    for (const topicId of [...this.outgoing.keys()]) this.stopTopic(topicId);
    this.disposed = true;
    this.clearAll();
    this.emit();
  }
}
