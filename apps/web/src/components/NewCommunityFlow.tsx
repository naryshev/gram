import "../styles/thread-polish.css";
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { COMMUNITY_DESCRIPTION_MAX, COMMUNITY_NAME_MAX } from "@gram/api-client";
import { useRuntime } from "./RuntimeProvider.js";
import { resizeImageToAvatarDataUrl } from "../lib/group-settings.js";

const EMOJI_PRESETS = ["🏔️", "📚", "🎵", "🚀", "⚡", "🌿", "🎨", "💬", "🏋️", "🌍"];
const DEFAULT_DESCRIPTION =
  "Hi everyone! This community is for members to chat in topic-based groups and get important announcements.";

function CommunityIllustration() {
  return (
    <div className="community-intro-art" aria-hidden="true">
      <svg viewBox="0 0 180 120" width="180" height="120" focusable="false">
        <rect
          x="14"
          y="10"
          width="152"
          height="100"
          rx="20"
          fill="var(--surface-active)"
          stroke="var(--ink)"
          strokeWidth="2.5"
        />
        <circle cx="48" cy="36" r="9" fill="var(--cta)" />
        <circle cx="34" cy="40" r="6.5" fill="var(--coral)" />
        <circle cx="62" cy="40" r="6.5" fill="var(--violet)" />
        <rect
          x="84"
          y="24"
          width="68"
          height="20"
          rx="10"
          fill="var(--panel)"
          stroke="var(--ink)"
          strokeWidth="2"
        />
        <rect
          x="74"
          y="54"
          width="78"
          height="20"
          rx="10"
          fill="var(--cta)"
          stroke="var(--ink)"
          strokeWidth="2"
        />
        <rect
          x="84"
          y="82"
          width="68"
          height="18"
          rx="9"
          fill="var(--panel)"
          stroke="var(--ink)"
          strokeWidth="2"
        />
        {/* Megaphone accent */}
        <path
          d="M22 72 L52 58 L52 94 L22 80 Z"
          fill="var(--coral)"
          stroke="var(--ink)"
          strokeWidth="2.2"
          strokeLinejoin="round"
        />
        <rect x="28" y="80" width="8" height="14" rx="3" fill="var(--ink)" />
      </svg>
    </div>
  );
}

export function NewCommunityFlow({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const runtime = useRuntime();
  const navigate = useNavigate();
  const titleId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<"intro" | "form">("intro");
  const [name, setName] = useState("");
  const [description, setDescription] = useState(DEFAULT_DESCRIPTION);
  const [icon, setIcon] = useState<string>("📚");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) {
      setStep("intro");
      setName("");
      setDescription(DEFAULT_DESCRIPTION);
      setIcon("📚");
      setAvatar(null);
      setPickerOpen(false);
      setBusy(false);
      setError("");
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        onClose();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  useEffect(() => {
    if (open && step === "form") {
      window.setTimeout(() => nameRef.current?.focus(), 40);
    }
  }, [open, step]);

  if (!open) return null;

  async function onPickPhoto(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    try {
      const dataUrl = await resizeImageToAvatarDataUrl(file);
      setAvatar(dataUrl);
      setPickerOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not process image.");
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError("");
    try {
      const created = runtime.chat.createCommunity
        ? await runtime.chat.createCommunity({
            name: trimmed,
            description: description.trim(),
            icon: avatar ? null : icon,
            avatar,
          })
        : await runtime.chat.createServer(trimmed);
      onClose();
      navigate(`/servers/${created.id}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create community.");
      setBusy(false);
    }
  }

  return (
    <div className="new-chat-layer is-open" data-testid="new-community-layer">
      <div className="new-chat-backdrop" aria-hidden="true" onClick={() => !busy && onClose()} />
      <div
        className="new-chat-sheet community-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className="new-chat-sheet-inner community-sheet-inner">
          {step === "intro" ? (
            <div className="community-intro" data-testid="community-intro">
              <div className="community-sheet-topbar is-intro">
                <span aria-hidden="true" />
                <button
                  type="button"
                  className="icon-btn new-chat-round-btn"
                  aria-label="Close"
                  onClick={onClose}
                >
                  ×
                </button>
              </div>
              <div className="community-intro-body">
                <CommunityIllustration />
                <h2 id={titleId} className="community-intro-title">
                  Create a new community
                </h2>
                <p className="community-intro-copy">
                  Bring together a neighborhood, team, or club. Organize topic-based groups for
                  members, and easily send them admin announcements.
                </p>
              </div>
              <div className="community-sheet-footer">
                <button
                  type="button"
                  className="btn community-cta-pill"
                  onClick={() => setStep("form")}
                >
                  Get started
                </button>
              </div>
            </div>
          ) : (
            <form className="community-form" onSubmit={onSubmit} data-testid="community-form">
              <div className="community-sheet-topbar">
                <button
                  type="button"
                  className="icon-btn new-chat-round-btn"
                  aria-label="Close"
                  disabled={busy}
                  onClick={onClose}
                >
                  ×
                </button>
                <h2 id={titleId} className="new-chat-title">
                  New community
                </h2>
                <span className="new-chat-titlebar-spacer" aria-hidden="true" />
              </div>

              <div className="community-form-body">
                <div className="community-avatar-picker">
                  <button
                    type="button"
                    className="community-avatar-preview"
                    aria-label="Choose community photo or emoji"
                    disabled={busy}
                    onClick={() => setPickerOpen((prev) => !prev)}
                  >
                    {avatar ? (
                      <img src={avatar} alt="" className="community-avatar-img" />
                    ) : (
                      <span className="community-avatar-emoji" aria-hidden="true">
                        {icon}
                      </span>
                    )}
                    <span className="community-avatar-badge" aria-hidden="true">
                      ✎
                    </span>
                  </button>
                  <button
                    type="button"
                    className="community-edit-link"
                    disabled={busy}
                    onClick={() => setPickerOpen((prev) => !prev)}
                  >
                    Edit
                  </button>

                  {pickerOpen ? (
                    <div className="community-picker-popover" role="group" aria-label="Icon and photo picker">
                      <div className="community-emoji-grid">
                        {EMOJI_PRESETS.map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`community-emoji-btn${!avatar && icon === preset ? " is-selected" : ""}`}
                            onClick={() => {
                              setAvatar(null);
                              setIcon(preset);
                              setPickerOpen(false);
                            }}
                          >
                            {preset}
                          </button>
                        ))}
                      </div>
                      <div className="community-picker-actions">
                        <button
                          type="button"
                          className="btn ghost sm"
                          onClick={() => fileRef.current?.click()}
                        >
                          Upload photo
                        </button>
                        {avatar ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            onClick={() => {
                              setAvatar(null);
                              setPickerOpen(false);
                            }}
                          >
                            Remove photo
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  <input
                    ref={fileRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    className="sr-only"
                    onChange={(e) => void onPickPhoto(e)}
                  />
                </div>

                <div className="community-field-wrap">
                  <input
                    ref={nameRef}
                    type="text"
                    className="community-name-input"
                    placeholder="Community name"
                    aria-label="Community name"
                    maxLength={COMMUNITY_NAME_MAX}
                    value={name}
                    disabled={busy}
                    onChange={(e) => setName(e.target.value)}
                  />
                  {name && !busy ? (
                    <button
                      type="button"
                      className="community-field-clear"
                      aria-label="Clear community name"
                      onClick={() => setName("")}
                    >
                      ×
                    </button>
                  ) : null}
                </div>

                <textarea
                  className="community-desc-input"
                  placeholder="Describe your community"
                  aria-label="Community description"
                  rows={4}
                  maxLength={COMMUNITY_DESCRIPTION_MAX}
                  value={description}
                  disabled={busy}
                  onChange={(e) => setDescription(e.target.value)}
                />

                {error ? (
                  <p className="hint err" role="alert">
                    {error}
                  </p>
                ) : null}
              </div>

              <div className="community-sheet-footer">
                <button
                  type="submit"
                  className="btn community-cta-pill"
                  disabled={busy || !name.trim()}
                >
                  {busy ? (
                    <span className="community-btn-loading">
                      <span className="community-spinner" aria-hidden="true" />
                      <span>Create community</span>
                    </span>
                  ) : (
                    "Create community"
                  )}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
