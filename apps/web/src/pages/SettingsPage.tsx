import QRCode from "qrcode";
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { connectWallet } from "../adapters/chain-wallet.js";
import { openHashPackForAdditionalPairing, prepareAdditionalWalletPairing } from "../adapters/wallet-connect.js";
import { DevicesPanel } from "../components/DevicesPanel.js";
import { GramIcon, type GramIconName } from "../components/GramIcons.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useGramSettings } from "../hooks/useGramSettings.js";
import { readThreadPrefs, updateThreadPrefs } from "../lib/thread-prefs.js";
import { useMobileThreadTransition } from "../hooks/useMobileThreadTransition.js";
import {
  clearAllChatCaches,
  clearChatCache,
  estimateStorage,
  formatBytes,
  listChatCaches,
  type ChatCacheEntry,
  type StorageEstimateSummary,
} from "../lib/chat-storage.js";
import { APP_ORIGIN, MISSING_PROJECT_ID_NOTICE } from "../lib/config.js";
import { formatHandle } from "../lib/handles.js";
import { resolveWalletProfile } from "../lib/profile.js";
import { useWalletAccounts, type WalletAccountSummary } from "../lib/accounts.js";
import { showCopiedToast } from "../components/MessageContextMenu.js";
import {
  applyTheme,
  persistTheme,
  readStoredTheme,
  type ThemePreference,
} from "../lib/theme.js";
import { useSession } from "../state/session.js";
import { DappSubscriptionsSection } from "../components/DappSubscriptionsSection.js";
import { useNotifyStore } from "../lib/notify-store.js";
import "../styles/settings-ios.css";
import { confirmIfFramed } from "../components/FramedConfirm.js";

/** The existing Gram invite link (same link as New chat > Share invite link). */
export const GRAM_INVITE_LINK = APP_ORIGIN + "/connect";

type SectionId = "account" | "privacy" | "devices" | "chats" | "notifications" | "storage" | "help";

const SECTIONS: Record<SectionId, string> = {
  account: "Account",
  privacy: "Privacy",
  devices: "Linked devices",
  chats: "Chats",
  notifications: "Notifications",
  storage: "Storage and data",
  help: "Help",
};

function isSection(value: string | undefined): value is SectionId {
  return Boolean(value && value in SECTIONS);
}

function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(max-width: 767px)");
    const onChange = () => setMobile(media.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  return mobile;
}

function messageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

/* ---------------------------------------------------------------- rows */

function RowIcon({ name, tone }: { name: GramIconName; tone: string }) {
  return (
    <span className={"ios-row-icon ios-tone-" + tone} aria-hidden="true">
      <GramIcon name={name} size={18} />
    </span>
  );
}

function Chevron() {
  return <GramIcon name="chevron" size={16} className="ios-chevron" />;
}

function LinkRow({
  to,
  icon,
  tone,
  label,
  value,
  id,
  detail,
}: {
  to: string;
  icon: GramIconName;
  tone: string;
  label: string;
  value?: string;
  id?: string;
  detail?: string;
}) {
  return (
    <Link className="ios-row" to={to} id={id}>
      <RowIcon name={icon} tone={tone} />
      <span className="ios-row-text">
        <span className="ios-row-label">{label}</span>
        {detail ? <span className="ios-row-detail">{detail}</span> : null}
      </span>
      {value ? <span className="ios-row-value">{value}</span> : null}
      <Chevron />
    </Link>
  );
}

function ButtonRow({
  icon,
  tone,
  label,
  onClick,
  danger,
  id,
  trailing,
  disabled,
  buttonRef,
}: {
  icon: GramIconName;
  tone: string;
  label: string;
  onClick: () => void;
  danger?: boolean;
  id?: string;
  trailing?: ReactNode;
  disabled?: boolean;
  buttonRef?: (node: HTMLButtonElement | null) => void;
}) {
  return (
    <button
      ref={buttonRef}
      className={"ios-row ios-row-button" + (danger ? " ios-row-danger" : "")}
      type="button"
      id={id}
      disabled={disabled}
      onClick={onClick}
    >
      <RowIcon name={icon} tone={tone} />
      <span className="ios-row-text">
        <span className="ios-row-label">{label}</span>
      </span>
      {trailing}
    </button>
  );
}

function Toggle({
  checked,
  onChange,
  label,
  id,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  id?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      id={id}
      className={"ios-toggle" + (checked ? " is-on" : "")}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="ios-toggle-knob" aria-hidden="true" />
    </button>
  );
}

function ToggleRow({
  icon,
  tone,
  label,
  checked,
  onChange,
  id,
  disabled = false,
}: {
  icon?: GramIconName;
  tone?: string;
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  id?: string;
  disabled?: boolean;
}) {
  return (
    <div className="ios-row ios-row-static" id={id}>
      {icon ? <RowIcon name={icon} tone={tone ?? "gold"} /> : null}
      <span className="ios-row-text">
        <span className="ios-row-label">{label}</span>
      </span>
      <Toggle checked={checked} onChange={onChange} label={label} disabled={disabled} />
    </div>
  );
}

function Group({ title, footer, children, id }: { title?: string; footer?: ReactNode; children: ReactNode; id?: string }) {
  return (
    <section className="ios-group-wrap" id={id}>
      {title ? <h2 className="ios-group-title">{title}</h2> : null}
      <div className="ios-group">{children}</div>
      {footer ? <p className="ios-group-footer">{footer}</p> : null}
    </section>
  );
}

function ConfirmBar({
  message,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="ios-confirm" role="alertdialog" aria-label={message}>
      <p>{message}</p>
      <div className="ios-confirm-actions">
        <button type="button" className="ios-confirm-cancel" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="ios-confirm-danger" onClick={onConfirm} autoFocus>
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- search */

interface SearchEntry {
  label: string;
  path: string[];
  to: string;
  keywords?: string;
  icon: GramIconName;
}

const SEARCH_INDEX: SearchEntry[] = [
  { label: "Account", path: ["Settings"], to: "/settings/account" , icon: "account" },
  { label: "Wallet ID", path: ["Settings", "Account"], to: "/settings/account#wallet-id", keywords: "account 0.0.x copy" , icon: "account" },
  { label: "Signed-in wallets", path: ["Settings", "Account"], to: "/settings/account#wallets" , icon: "account" },
  { label: "Privacy", path: ["Settings"], to: "/settings/privacy", icon: "lock" },
  { label: "Read receipts", path: ["Settings", "Privacy"], to: "/settings/privacy#send-read-receipts", keywords: "seen ticks privacy", icon: "lock" },
  { label: "Typing indicators", path: ["Settings", "Privacy"], to: "/settings/privacy#typing-indicators", keywords: "typing privacy", icon: "typing" },
  { label: "Linked devices", path: ["Settings"], to: "/settings/devices", keywords: "manage devices" , icon: "devices" },
  { label: "Chats", path: ["Settings"], to: "/settings/chats" , icon: "chats" },
  { label: "Theme", path: ["Settings", "Chats"], to: "/settings/chats#theme", keywords: "appearance light dark system" , icon: "theme" },
  { label: "Enter to send", path: ["Settings", "Chats"], to: "/settings/chats#enter-to-send", keywords: "keyboard" , icon: "keyboard" },
  { label: "Clear all chats", path: ["Settings", "Chats"], to: "/settings/chats#clear-chats" , icon: "delete" },
  { label: "Notifications", path: ["Settings"], to: "/settings/notifications" , icon: "bell" },
  { label: "Message notifications", path: ["Settings", "Notifications"], to: "/settings/notifications#message-notifications", keywords: "show notifications badges" , icon: "chats" },
  { label: "Group notifications", path: ["Settings", "Notifications"], to: "/settings/notifications#group-notifications", keywords: "show notifications badges" , icon: "bell" },
  { label: "Storage and data", path: ["Settings"], to: "/settings/storage" , icon: "storage" },
  { label: "Manage storage", path: ["Settings", "Storage and data"], to: "/settings/storage/manage" , icon: "storage" },
  { label: "Upload quality", path: ["Settings", "Storage and data"], to: "/settings/storage#upload-quality", keywords: "hd standard photos" , icon: "photo" },
  { label: "Help", path: ["Settings"], to: "/settings/help", keywords: "privacy policy terms" , icon: "help" },
  { label: "Invite a friend", path: ["Settings"], to: "/settings#invite", keywords: "share link" , icon: "invite" },
  { label: "QR code", path: ["Settings"], to: "/settings#qr", keywords: "invite" , icon: "qr" },
];

export function filterSettingsSearch(query: string): SearchEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return SEARCH_INDEX.filter((entry) =>
    (entry.label + " " + entry.path.join(" ") + " " + (entry.keywords ?? "")).toLowerCase().includes(needle),
  );
}

/* ---------------------------------------------------------------- QR sheet */

function QrSheet({ link, accountId, onClose }: { link: string; accountId: string; onClose: () => void }) {
  const [svg, setSvg] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let cancelled = false;
    QRCode.toString(link, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#2b1238", light: "#ffffff" } })
      .then((markup) => {
        if (!cancelled) setSvg(markup);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [link]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function share() {
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: "Gram invite", text: "Chat with me on Gram", url: link });
        return;
      } catch {
        // Fall back to copying.
      }
    }
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return createPortal(
    <div className="ios-sheet-layer" onClick={onClose}>
      <div
        className="ios-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Your Gram QR code"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="ios-sheet-grabber" aria-hidden="true" />
        <h2>Your Gram QR code</h2>
        <p className="ios-sheet-sub">{accountId}</p>
        <div
          className="ios-qr"
          role="img"
          aria-label={"QR code for " + link}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
        <p className="ios-sheet-link">{link}</p>
        <button type="button" className="ios-sheet-primary" onClick={() => void share()}>
          <GramIcon name="share" size={18} />
          {copied ? "Invite link copied" : "Share invite link"}
        </button>
        <button type="button" className="ios-sheet-close" onClick={onClose} autoFocus>
          Done
        </button>
      </div>
    </div>,
    document.body,
  );
}

/* ---------------------------------------------------------------- root */

function ProfileCard() {
  const session = useSession((state) => state.session);
  const profiles = useSession((state) => state.profiles);
  if (!session) return null;
  const profile = profiles[session.accountId];
  const name = profile?.displayName?.trim() ? formatHandle(profile.displayName.trim()) : session.accountId;
  const initial = profile?.displayName?.trim() ? profile.displayName.trim().slice(0, 1).toUpperCase() : session.accountId.slice(-2);
  return (
    <div className="ios-group ios-profile-card">
      <Link className="ios-row ios-profile-main" to="/settings/account">
        <span className="ios-profile-avatar" aria-hidden="true">
          {profile?.avatarUrl ? <img src={profile.avatarUrl} alt="" /> : initial}
        </span>
        <span className="ios-row-text">
          <span className="ios-profile-name">{name}</span>
          <span className="ios-row-detail">
            {session.accountId}
            {session.walletName ? " · " + session.walletName : ""}
          </span>
        </span>
        <Chevron />
      </Link>
    </div>
  );
}

/* ---------------------------------------------------------------- subpages */

function AccountPage({ onLogOut, logoutPending, logoutError }: { onLogOut: () => void; logoutPending: boolean; logoutError: string }) {
  const session = useSession((state) => state.session);
  const wallets = useWalletAccounts();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    prepareAdditionalWalletPairing();
  }, []);

  if (!session) {
    return <p className="ios-group-footer">Log in to see your account.</p>;
  }

  const walletRows: WalletAccountSummary[] = wallets.accounts.some((a) => a.accountId === session.accountId)
    ? wallets.accounts
    : [{ accountId: session.accountId, status: "signed-in", isActive: true }, ...wallets.accounts];

  async function copyId(accountId: string) {
    try {
      await navigator.clipboard.writeText(accountId);
      showCopiedToast("Copied");
    } catch {
      // Clipboard unavailable; nothing to confirm.
    }
  }

  async function run(id: string, action: (id: string) => Promise<void>) {
    setBusyId(id);
    setError("");
    try {
      await action(id);
    } catch (cause) {
      setError(messageOf(cause, "Could not update accounts."));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <>
      <Group title="Signed-in wallets" id="wallets">
        <div id="wallet-id" className="ios-wallet-list">
          {walletRows.map((account: WalletAccountSummary) => {
            const label = account.displayName?.trim() ? formatHandle(account.displayName.trim()) : account.accountId;
            return (
              <div
                className={"ios-row ios-row-static ios-wallet-row" + (account.isActive ? " is-active-wallet" : "")}
                key={account.accountId}
              >
                <span className="ios-profile-avatar ios-wallet-avatar" aria-hidden="true">
                  {account.avatarUrl ? <img src={account.avatarUrl} alt="" /> : account.displayName?.trim() ? label.slice(0, 1).toUpperCase() : account.accountId.slice(-2)}
                </span>
                <span className="ios-row-text">
                  <span className="ios-row-label">
                    {label}
                    {account.isActive ? <span className="ios-wallet-active-tag">Active</span> : null}
                  </span>
                  <span className="ios-row-detail ios-wallet-id-line">
                    <span>{account.accountId}</span>
                    <button
                      type="button"
                      className="ios-copy-icon-btn"
                      aria-label={"Copy account number " + account.accountId}
                      title="Copy account number"
                      onClick={() => void copyId(account.accountId)}
                    >
                      <GramIcon name="copy" size={18} />
                    </button>
                  </span>
                  <span className={"ios-wallet-status " + (account.status === "signed-in" ? "signed-in" : "needs-resign")}>
                    <span className="ios-wallet-status-dot" aria-hidden="true" />
                    {account.status === "signed-in" ? "Signed in" : "Needs to sign again"}
                  </span>
                </span>
                <span className="ios-wallet-actions">
                  {!account.isActive ? (
                    <button
                      type="button"
                      className="ios-inline-btn"
                      disabled={busyId === account.accountId}
                      onClick={() => void run(account.accountId, wallets.switchAccount)}
                    >
                      {account.status === "needs-sign-in" ? "Sign in" : "Switch"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="ios-inline-btn ios-inline-danger ios-wallet-signout"
                    disabled={busyId === account.accountId}
                    onClick={() => void (async () => {
                      if (!(await confirmIfFramed(`Sign out ${account.accountId}?`))) return;
                      await run(account.accountId, wallets.signOut);
                    })()}
                  >
                    Sign out
                  </button>
                </span>
              </div>
            );
          })}
        </div>
        <ButtonRow icon="plus" tone="gold" label="Add account" onClick={() => {
            openHashPackForAdditionalPairing(wallets.activeAccountId ?? undefined);
            void run("add", () => wallets.addAccount());
          }} />
      </Group>
      {error ? (
        <p className="hint err" role="alert">
          {error}
        </p>
      ) : null}

      {wallets.accounts.length <= 1 ? (
        <Group>
          <ButtonRow
            icon="logout"
            tone="red"
            label={logoutPending ? "Logging out…" : "Log out"}
            danger
            disabled={logoutPending}
            onClick={() => {
              void (async () => {
                if (!(await confirmIfFramed("Log out of Gram?"))) return;
                onLogOut();
              })();
            }}
          />
        </Group>
      ) : null}
      {logoutError ? (
        <p className="hint err" role="alert">
          {logoutError}
        </p>
      ) : null}
    </>
  );
}

function ChatsSettingsPage() {
  const session = useSession((state) => state.session);
  const runtime = useRuntime();
  const accountId = session?.accountId ?? null;
  const { settings, update } = useGramSettings(accountId);
  const [theme, setTheme] = useState<ThemePreference>(() => readStoredTheme());
  const [confirmClear, setConfirmClear] = useState(false);
  const [cleared, setCleared] = useState(false);

  function chooseTheme(next: ThemePreference) {
    setTheme(next);
    applyTheme(next);
    persistTheme(next);
  }

  function clearAll() {
    if (!accountId) return;
    const state = useSession.getState();
    const keys = new Set([...Object.keys(state.threads), ...listChatCaches(accountId).map((entry) => entry.threadKey)]);
    for (const key of keys) {
      const head = runtime.chat.threadHeadSeq?.(key) ?? 0;
      if (head > 0) {
        runtime.chat.prepareClearChat?.(key, state.threads[key] ?? []);
        updateThreadPrefs(accountId, key, { clearedUpToSeq: head });
        void runtime.chat.syncThreadState?.(key, { clearedUpToSeq: head });
      }
    }
    useSession.setState({ threadPrefs: readThreadPrefs(accountId) });
    clearAllChatCaches(accountId);
    for (const key of Object.keys(state.threads)) state.setThread(key, []);
    setConfirmClear(false);
    setCleared(true);
  }

  const options: Array<{ value: ThemePreference; label: string }> = [
    { value: "system", label: "System" },
    { value: "light", label: "Light" },
    { value: "dark", label: "Dark" },
  ];

  return (
    <>
      <Group title="Display">
        <div className="ios-row ios-row-static" id="theme">
          <RowIcon name="theme" tone="plum" />
          <span className="ios-row-text">
            <span className="ios-row-label">Theme</span>
          </span>
        </div>
        <div className="ios-segmented" role="radiogroup" aria-label="Theme">
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={theme === option.value}
              className={"ios-segment" + (theme === option.value ? " is-selected" : "")}
              onClick={() => chooseTheme(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </Group>
      <Group footer="On desktop, pressing Enter sends your message. Turn this off to keep Enter from sending.">
        <ToggleRow
          icon="keyboard"
          tone="blue"
          label="Enter to send"
          checked={settings.enterToSend}
          onChange={(next) => update({ enterToSend: next })}
          id="enter-to-send"
        />
      </Group>
      {accountId ? (
        <Group footer="Removes cached messages for every chat of this account on this device. Your chats stay in the list and reload from the network.">
          {confirmClear ? (
            <ConfirmBar
              message="Clear all chats on this device?"
              confirmLabel="Clear all chats"
              onConfirm={clearAll}
              onCancel={() => setConfirmClear(false)}
            />
          ) : (
            <ButtonRow
              icon="delete"
              tone="red"
              label="Clear all chats"
              danger
              id="clear-chats"
              onClick={() => {
                setCleared(false);
                setConfirmClear(true);
              }}
            />
          )}
        </Group>
      ) : null}
      {cleared ? (
        <p className="ios-group-footer" role="status">
          All chats were cleared on this device.
        </p>
      ) : null}
    </>
  );
}

function NotificationsPage() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const { settings, update } = useGramSettings(session?.accountId ?? null);
  const notifyEnabled = useNotifyStore((state) => state.enabled);
  const subscriptions = useNotifyStore((state) => state.subscriptions);

  useEffect(() => {
    if (!notifyEnabled || !session) return;
    let cancelled = false;
    const ctx = runtime.chat.getNotifyContext?.();
    if (!ctx || ctx.accountId !== session.accountId) return;
    void runtime.notify?.refreshSubscriptions(ctx).catch(() => {
      if (!cancelled) {
        // Leave existing state intact on transient refresh failure.
      }
    });
    return () => {
      cancelled = true;
    };
  }, [notifyEnabled, runtime, session]);

  const runSubAction =
    (action: (ctx: NonNullable<ReturnType<NonNullable<typeof runtime.chat.getNotifyContext>>>, dappId: string) => Promise<void>) =>
    async (dappId: string) => {
      if (!session) return;
      const ctx = runtime.chat.getNotifyContext?.();
      if (!ctx || ctx.accountId !== session.accountId) return;
      await action(ctx, dappId);
    };

  return (
    <>
      <Group title="Message notifications" footer="Controls unread badges for direct messages.">
        <ToggleRow
          icon="chats"
          tone="green"
          label="Show notifications"
          checked={settings.messageNotifications}
          onChange={(next) => update({ messageNotifications: next })}
          id="message-notifications"
        />
      </Group>
      <Group title="Group notifications" footer="Controls unread badges for groups.">
        <ToggleRow
          icon="bell"
          tone="gold"
          label="Show notifications"
          checked={settings.groupNotifications}
          onChange={(next) => update({ groupNotifications: next })}
          id="group-notifications"
        />
      </Group>
      {notifyEnabled ? (
        <Group
          title="dApp notifications"
          footer="Allow, mute, or unsubscribe from approved dApps for this wallet."
        >
          <DappSubscriptionsSection
            subscriptions={subscriptions}
            onAllow={runSubAction((ctx, dappId) => runtime.notify!.allowDapp(ctx, dappId))}
            onMute={runSubAction((ctx, dappId) => runtime.notify!.muteDapp(ctx, dappId))}
            onUnsubscribe={runSubAction((ctx, dappId) => runtime.notify!.unsubscribeDapp(ctx, dappId))}
          />
        </Group>
      ) : null}
    </>
  );
}

type LoadState = "loading" | "ready" | "unavailable";

/**
 * Settings > Privacy. Read receipts reuse Client's account-wide setting from PR #71
 * (moved here from Notifications, so there is one toggle). Typing indicators only
 * render when GET /v1/me/settings/typing-indicators succeeds (feature detection).
 */
function PrivacyPage() {
  const runtime = useRuntime();
  const session = useSession((state) => state.session);
  const { settings, update } = useGramSettings(session?.accountId ?? null);
  const accountId = session?.accountId ?? null;
  const [receiptsState, setReceiptsState] = useState<LoadState>("loading");
  const [receiptsError, setReceiptsError] = useState("");
  const [typing, setTyping] = useState<boolean | null>(null);
  const [typingError, setTypingError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setReceiptsState("loading");
    setTyping(null);
    if (!accountId) {
      setReceiptsState("unavailable");
      return;
    }
    const load = runtime.chat.loadReadReceiptsSetting;
    if (!load) {
      setReceiptsState("unavailable");
    } else {
      void load
        .call(runtime.chat)
        .then((value) => {
          if (cancelled) return;
          update({ sendReadReceipts: value });
          setReceiptsState("ready");
        })
        .catch(() => {
          if (!cancelled) setReceiptsState("unavailable");
        });
    }
    void runtime.chat.getTypingIndicatorsSetting?.().then((value) => {
      if (!cancelled && typeof value === "boolean") setTyping(value);
    });
    return () => {
      cancelled = true;
    };
    // Load once per account.
  }, [accountId, runtime]);

  function changeReceipts(next: boolean) {
    const previous = settings.sendReadReceipts;
    setReceiptsError("");
    update({ sendReadReceipts: next });
    void Promise.resolve(runtime.chat.setReadReceiptsSetting?.(next)).catch(() => {
      update({ sendReadReceipts: previous });
      setReceiptsError("Couldn't update read receipts. Try again.");
    });
  }

  function changeTyping(next: boolean) {
    const previous = typing;
    setTypingError("");
    setTyping(next);
    void Promise.resolve(runtime.chat.setTypingIndicatorsSetting?.(next))
      .then((value) => {
        if (typeof value === "boolean") setTyping(value);
      })
      .catch(() => {
        setTyping(previous);
        setTypingError("Couldn't update typing indicators. Try again.");
      });
  }

  const receiptsDisabled = receiptsState !== "ready";
  return (
    <>
      <Group
        title="Read receipts"
        footer={
          receiptsState === "unavailable"
            ? accountId
              ? "Read receipts can't be loaded right now. Check your connection and try again."
              : "Log in to change read receipts."
            : "When turned off, other people will not see when you have read their messages."
        }
      >
        <ToggleRow
          icon="lock"
          tone="blue"
          label="Send read receipts"
          checked={settings.sendReadReceipts}
          disabled={receiptsDisabled}
          onChange={changeReceipts}
          id="send-read-receipts"
        />
      </Group>
      {receiptsError ? (
        <p className="hint err" role="alert">
          {receiptsError}
        </p>
      ) : null}
      {typing !== null ? (
        <Group
          title="Typing indicators"
          footer="When turned off, other people will not see when you are typing."
        >
          <ToggleRow
            icon="typing"
            tone="green"
            label="Typing indicators"
            checked={typing}
            onChange={changeTyping}
            id="typing-indicators"
          />
        </Group>
      ) : null}
      {typingError ? (
        <p className="hint err" role="alert">
          {typingError}
        </p>
      ) : null}
    </>
  );
}

function useChatNames(): (threadKey: string) => string {
  const profiles = useSession((state) => state.profiles);
  const groups = useSession((state) => state.groups);
  const session = useSession((state) => state.session);
  return (threadKey: string) => {
    if (session && threadKey === session.accountId) return "Saved notes";
    if (threadKey.startsWith("group:")) {
      const id = threadKey.slice("group:".length);
      return groups.find((group) => group.id === id)?.name || "Group";
    }
    const name = profiles[threadKey]?.displayName?.trim();
    return name ? formatHandle(name) : threadKey;
  };
}

function StoragePage() {
  const session = useSession((state) => state.session);
  const { settings, update } = useGramSettings(session?.accountId ?? null);
  const choices: Array<{ value: "standard" | "hd"; label: string; detail: string }> = [
    { value: "standard", label: "Standard", detail: "Photos are resized to 1600 px and compressed" },
    { value: "hd", label: "HD", detail: "Photos are sent at original quality" },
  ];
  return (
    <>
      <Group>
        <LinkRow to="/settings/storage/manage" icon="storage" tone="green" label="Manage storage" />
      </Group>
      <Group title="Upload quality" footer="Applies to photos you send as attachments.">
        <div id="upload-quality" role="radiogroup" aria-label="Upload quality">
          {choices.map((choice) => (
            <button
              key={choice.value}
              type="button"
              role="radio"
              aria-checked={settings.uploadQuality === choice.value}
              className="ios-row ios-row-button"
              onClick={() => update({ uploadQuality: choice.value })}
            >
              <RowIcon name={choice.value === "hd" ? "hd" : "photo"} tone="blue" />
              <span className="ios-row-text">
                <span className="ios-row-label">{choice.label}</span>
                <span className="ios-row-detail">{choice.detail}</span>
              </span>
              {settings.uploadQuality === choice.value ? (
                <span className="ios-active-check" aria-hidden="true">
                  <GramIcon name="check" size={18} />
                </span>
              ) : null}
            </button>
          ))}
        </div>
      </Group>
    </>
  );
}

function ManageStoragePage() {
  const session = useSession((state) => state.session);
  const runtime = useRuntime();
  const accountId = session?.accountId ?? null;
  const nameFor = useChatNames();
  const [estimate, setEstimate] = useState<StorageEstimateSummary | null>(null);
  const [entries, setEntries] = useState<ChatCacheEntry[]>([]);
  const [pending, setPending] = useState<string | null>(null);
  const [status, setStatus] = useState("");

  useEffect(() => {
    let cancelled = false;
    void estimateStorage().then((result) => {
      if (!cancelled) setEstimate(result);
    });
    return () => {
      cancelled = true;
    };
  }, [entries]);

  useEffect(() => {
    setEntries(accountId ? listChatCaches(accountId) : []);
  }, [accountId]);

  function clearOne(threadKey: string) {
    if (!accountId) return;
    const head = runtime.chat.threadHeadSeq?.(threadKey) ?? 0;
    if (head > 0) {
      runtime.chat.prepareClearChat?.(threadKey, useSession.getState().threads[threadKey] ?? []);
    }
    clearChatCache(accountId, threadKey);
    if (head > 0) {
      const nextPrefs = updateThreadPrefs(accountId, threadKey, { clearedUpToSeq: head });
      useSession.setState({ threadPrefs: nextPrefs });
      void runtime.chat.syncThreadState?.(threadKey, { clearedUpToSeq: head });
    }
    useSession.getState().setThread(threadKey, []);
    setEntries(listChatCaches(accountId));
    setPending(null);
    setStatus("Cleared cached messages for " + nameFor(threadKey) + ".");
    void estimateStorage().then(setEstimate);
  }

  const usage = estimate?.usage ?? 0;
  const quota = estimate?.quota ?? 0;
  const pct = quota > 0 ? Math.min(100, Math.max(1, (usage / quota) * 100)) : 0;

  return (
    <>
      <Group title="Storage">
        <div className="ios-storage-summary">
          {estimate?.supported ? (
            <>
              <div className="ios-storage-legend">
                <span>
                  <i className="ios-dot ios-dot-used" /> Used <b>{formatBytes(usage)}</b>
                </span>
                <span>
                  <i className="ios-dot" /> Free <b>{formatBytes(Math.max(0, quota - usage))}</b>
                </span>
              </div>
              <div
                className="ios-storage-bar"
                role="meter"
                aria-label="Storage used"
                aria-valuemin={0}
                aria-valuemax={quota}
                aria-valuenow={usage}
              >
                <span style={{ width: pct + "%" }} />
              </div>
            </>
          ) : (
            <p className="ios-row-detail">Storage estimates are not available in this browser.</p>
          )}
        </div>
      </Group>
      <Group title="Chats" footer="Sizes are the cached messages stored on this device for each chat.">
        {entries.length === 0 ? (
          <p className="ios-empty">No cached chats on this device.</p>
        ) : (
          entries.map((entry) => (
            <div key={entry.threadKey}>
              <div className="ios-row ios-row-static">
                <RowIcon name={entry.threadKey.startsWith("group:") ? "invite" : "chats"} tone="blue" />
                <span className="ios-row-text">
                  <span className="ios-row-label">{nameFor(entry.threadKey)}</span>
                  <span className="ios-row-detail">
                    {entry.messages} {entry.messages === 1 ? "message" : "messages"}
                  </span>
                </span>
                <span className="ios-row-value">{formatBytes(entry.bytes)}</span>
                <button
                  type="button"
                  className="ios-inline-btn ios-inline-danger"
                  aria-label={"Clear " + nameFor(entry.threadKey)}
                  onClick={() => setPending(entry.threadKey)}
                >
                  Clear
                </button>
              </div>
              {pending === entry.threadKey ? (
                <ConfirmBar
                  message={"Clear cached messages for " + nameFor(entry.threadKey) + "?"}
                  confirmLabel="Clear chat"
                  onConfirm={() => clearOne(entry.threadKey)}
                  onCancel={() => setPending(null)}
                />
              ) : null}
            </div>
          ))
        )}
      </Group>
      {status ? (
        <p className="ios-group-footer" role="status">
          {status}
        </p>
      ) : null}
    </>
  );
}

function HelpPage() {
  return (
    <>
      <Group title="About Gram" footer="Gram is beta, unaudited software. Zero cookies, zero trackers, and non-custodial Hedera mainnet wallet connections.">
        <a className="ios-row" href="https://usegram.app" target="_blank" rel="noopener noreferrer">
          <RowIcon name="help" tone="blue" />
          <span className="ios-row-text">
            <span className="ios-row-label">usegram.app</span>
          </span>
          <GramIcon name="external" size={16} className="ios-chevron" />
        </a>
      </Group>
      <Group title="Legal">
        <LinkRow to="/privacy" icon="doc" tone="plum" label="Privacy Policy" />
        <LinkRow to="/terms" icon="doc" tone="plum" label="Terms & Conditions" />
      </Group>
    </>
  );
}

/* ---------------------------------------------------------------- page */

export function SettingsPage() {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams();
  const mobile = useIsMobile();
  const session = useSession((state) => state.session);
  const setSession = useSession((state) => state.setSession);
  const setProfile = useSession((state) => state.setProfile);
  const reset = useSession((state) => state.reset);
  const [query, setQuery] = useState("");
  const [qrOpen, setQrOpen] = useState(false);
  const [inviteStatus, setInviteStatus] = useState("");
  const [loginPending, setLoginPending] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [logoutPending, setLogoutPending] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const [accountStatus, setAccountStatus] = useState("");
  const loginRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
  const configured = Boolean(runtime.projectId);

  const parts = location.pathname.split("/").filter(Boolean);
  const sectionParam = parts[1] ?? params.section;
  const section: SectionId | null = isSection(sectionParam) ? sectionParam : null;
  const manageStorage = section === "storage" && parts[2] === "manage";
  const subOpen = section !== null;

  const parentPath = manageStorage ? "/settings/storage" : "/settings";
  const transition = useMobileThreadTransition({
    mobile,
    threadOpen: subOpen,
    pathname: location.pathname,
    onNavigateBack: () => navigate(parentPath),
  });
  const overlayMounted = mobile && (subOpen || transition.phase === "exiting");
  const lastSection = useRef<SectionId | null>(null);
  if (section) lastSection.current = section;
  const shownSection = section ?? lastSection.current;

  // Hide the mobile tab bar on Settings subpages, in sync with the push/pop.
  const settingsPhase = transition.phase;
  useEffect(() => {
    const root = document.documentElement;
    if (mobile && overlayMounted) {
      root.dataset.settingsSubpage = subOpen && settingsPhase !== "exiting" ? "open" : "exiting";
    } else {
      delete root.dataset.settingsSubpage;
    }
    return () => {
      delete root.dataset.settingsSubpage;
    };
  }, [mobile, overlayMounted, subOpen, settingsPhase]);

  // Scroll to and briefly highlight a row targeted by search (#anchor).
  useEffect(() => {
    const hash = location.hash.replace(/^#/, "");
    if (!hash) return;
    const timer = window.setTimeout(() => {
      const target = document.getElementById(hash);
      if (!target) return;
      target.scrollIntoView?.({ block: "center" });
      target.classList.add("ios-row-highlight");
      window.setTimeout(() => target.classList.remove("ios-row-highlight"), 1600);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [location.hash, location.pathname]);

  async function logIn() {
    setLoginPending(true);
    setLoginError("");
    setAccountStatus("");
    try {
      const next = await connectWallet(runtime.connector);
      const previous = useSession.getState().session;
      const chatAccount = runtime.chat.currentAccountId?.() ?? null;
      const previousDiffers = Boolean(previous && previous.accountId !== next.accountId);
      if (previousDiffers || (chatAccount !== null && chatAccount !== next.accountId)) {
        runtime.chat.detachAccount?.();
      }
      if (previousDiffers) reset();
      setSession(next);
      const resolved = await resolveWalletProfile(next.accountId, runtime.profileProviders);
      setProfile(next.accountId, resolved);
      await runtime.chat.ensureReady(next, { explicitDeviceLink: true });
      await runtime.chat.openSelf();
      navigate("/chats/" + next.accountId);
    } catch (cause) {
      setLoginError(messageOf(cause, "Wallet connection failed."));
    } finally {
      setLoginPending(false);
    }
  }

  async function logOut() {
    const activeSession = session;
    if (!activeSession) return;
    setLogoutPending(true);
    setLogoutError("");
    setAccountStatus("");
    runtime.chat.disconnect();
    reset();
    try {
      await activeSession.disconnect();
    } catch {
      // Local state was already cleared above.
    } finally {
      setLogoutPending(false);
      setAccountStatus("You are logged out on this browser.");
      requestAnimationFrame(() => loginRef.current?.focus());
    }
  }

  async function inviteFriend() {
    if (typeof navigator.share === "function") {
      try {
        await navigator.share({ title: "Gram", text: "Chat with me on Gram", url: GRAM_INVITE_LINK });
        return;
      } catch {
        // Fall through to copy.
      }
    }
    try {
      await navigator.clipboard.writeText(GRAM_INVITE_LINK);
      setInviteStatus("Invite link copied");
    } catch {
      setInviteStatus(GRAM_INVITE_LINK);
    }
  }

  const results = useMemo(() => filterSettingsSearch(query), [query]);
  const searching = query.trim().length > 0;

  const root = (
    <div className="settings-page ios-settings" data-settings-view="root">
      <header className="ios-large-header">
        <h1>Settings</h1>
      </header>
      <label className="ios-search">
        <GramIcon name="search" size={18} />
        <input
          type="search"
          placeholder="Search"
          aria-label="Search settings"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      {searching ? (
        <Group title="Results">
          {results.length === 0 ? (
            <p className="ios-empty">No results for “{query.trim()}”</p>
          ) : (
            <ul className="ios-search-results" aria-label="Settings search results">
              {results.map((entry) => (
                <li key={entry.to + entry.label}>
                  <Link className="ios-row" to={entry.to} onClick={() => setQuery("")}>
                    <RowIcon name={entry.icon} tone="gray" />
                    <span className="ios-row-text">
                      <span className="ios-row-label">{entry.label}</span>
                      <span className="ios-row-detail">{entry.path.join(" › ")}</span>
                    </span>
                    <Chevron />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Group>
      ) : (
        <>
          {session ? (
            <ProfileCard />
          ) : (
            <Group>
              <div className="ios-login">
                <p className="note">
                  Log in with HashPack, Blade, or another Hedera wallet through WalletConnect. Gram accepts
                  native <strong>0.0.x</strong> accounts on mainnet only.
                </p>
                {!configured ? (
                  <p className="hint err" role="alert">
                    {MISSING_PROJECT_ID_NOTICE}
                  </p>
                ) : null}
                {configured ? (
                  <button
                    ref={(node) => {
                      loginRef.current = node;
                    }}
                    className="btn"
                    type="button"
                    disabled={loginPending}
                    aria-busy={loginPending || undefined}
                    onClick={() => void logIn()}
                  >
                    <GramIcon name="login" size={22} />
                    {loginPending ? "Connecting…" : "Log in"}
                  </button>
                ) : (
                  <Link
                    ref={(node) => {
                      loginRef.current = node;
                    }}
                    className="btn"
                    to="/connect"
                  >
                    Log in
                  </Link>
                )}
                {loginError ? (
                  <p className="hint err" role="alert">
                    {loginError}
                  </p>
                ) : null}
              </div>
            </Group>
          )}
          {accountStatus ? (
            <p className="ios-group-footer" role="status">
              {accountStatus}
            </p>
          ) : null}

          {session ? (
            <Group>
              <LinkRow to="/settings/devices" icon="devices" tone="blue" label="Linked devices" />
            </Group>
          ) : null}

          <Group>
            {session ? <LinkRow to="/settings/account" icon="account" tone="plum" label="Account" /> : null}
            <LinkRow to="/settings/privacy" icon="lock" tone="blue" label="Privacy" />
            <LinkRow to="/settings/chats" icon="chats" tone="green" label="Chats" />
            <LinkRow to="/settings/notifications" icon="bell" tone="red" label="Notifications" />
            <LinkRow to="/settings/storage" icon="storage" tone="gold" label="Storage and data" />
          </Group>

          <Group>
            <LinkRow to="/settings/help" icon="help" tone="blue" label="Help" />
            <ButtonRow
              icon="invite"
              tone="gold"
              label="Invite a friend"
              id="invite"
              onClick={() => void inviteFriend()}
              trailing={inviteStatus ? <span className="ios-row-value">{inviteStatus}</span> : null}
            />
          </Group>

          {session ? (
            <Group>
              <ButtonRow
                icon="logout"
                tone="red"
                label={logoutPending ? "Logging out…" : "Log out"}
                danger
                disabled={logoutPending}
                onClick={() => {
                void (async () => {
                  if (!(await confirmIfFramed("Log out of Gram?"))) return;
                  void logOut();
                })();
              }}
              />
            </Group>
          ) : null}
          {logoutError ? (
            <p className="hint err" role="alert">
              {logoutError}
            </p>
          ) : null}
          {session ? (
            <Group>
              <ButtonRow icon="qr" tone="plum" label="Your Gram QR code" id="qr" onClick={() => setQrOpen(true)} />
            </Group>
          ) : null}
          <p className="ios-group-footer ios-beta-note">Gram is beta, unaudited software.</p>
        </>
      )}
      {qrOpen && session ? (
        <QrSheet link={GRAM_INVITE_LINK} accountId={session.accountId} onClose={() => setQrOpen(false)} />
      ) : null}
    </div>
  );

  const subTitle = manageStorage ? "Manage storage" : shownSection ? SECTIONS[shownSection] : "";
  const backLabel = manageStorage ? "Storage and data" : "Settings";
  const sub = shownSection ? (
    <div className="settings-page ios-settings ios-subpage" data-settings-view={manageStorage ? "manage" : shownSection}>
      <header className="ios-sub-header">
        <button
          type="button"
          className="ios-back"
          aria-label={"Back to " + backLabel}
          onClick={(event: MouseEvent<HTMLButtonElement>) => {
            if (!transition.triggerBack(event)) navigate(parentPath);
          }}
        >
          <GramIcon name="back" size={22} />
          <span>{backLabel}</span>
        </button>
        <h1>{subTitle}</h1>
      </header>
      {shownSection === "account" ? (
        <AccountPage onLogOut={() => void logOut()} logoutPending={logoutPending} logoutError={logoutError} />
      ) : null}
      {shownSection === "devices" ? (
        <div className="ios-devices">
          <DevicesPanel />
        </div>
      ) : null}
      {shownSection === "chats" ? <ChatsSettingsPage /> : null}
      {shownSection === "notifications" ? <NotificationsPage /> : null}
      {shownSection === "privacy" ? <PrivacyPage /> : null}
      {shownSection === "storage" ? (manageStorage ? <ManageStoragePage /> : <StoragePage />) : null}
      {shownSection === "help" ? <HelpPage /> : null}
    </div>
  ) : null;

  if (!mobile) {
    return (
      <div className="ios-settings-desktop">
        <div className="ios-settings-desktop-list">{root}</div>
        <div className="ios-settings-desktop-detail">
          {sub ?? (
            <div className="ios-settings-placeholder">
              <GramIcon name="chats" size={40} />
              <p>Select a setting</p>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={
        "ios-settings-stack" +
        (overlayMounted ? " settings-sub-open settings-phase-" + transition.phase : "")
      }
    >
      <div
        className="ios-settings-root-layer"
        ref={(node) => {
          transition.underlayRef.current = node;
        }}
        aria-hidden={subOpen || undefined}
        inert={subOpen || undefined}
      >
        {root}
      </div>
      {overlayMounted ? (
        <>
          <div
            className="ios-settings-scrim"
            aria-hidden="true"
            ref={(node) => {
              transition.scrimRef.current = node;
            }}
          />
          <div
            className="ios-settings-overlay"
            ref={(node) => {
              transition.overlayRef.current = node;
            }}
            {...transition.overlayHandlers}
          >
            {sub}
          </div>
        </>
      ) : null}
    </div>
  );
}

