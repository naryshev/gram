import { useCallback, useEffect, useMemo, useState } from "react";
import type { ChatBubble } from "../lib/chat-service.js";
import {
  canDeleteAllForEveryone,
  type Message,
  type MessageActionCallbacks,
} from "../lib/message-actions.js";
import { messageKey } from "../lib/message-ux.js";
import { useRuntime } from "../components/RuntimeProvider.js";
import { useSession } from "../state/session.js";

export interface UseMessageActionsResult {
  callbacks: MessageActionCallbacks;
  editingMessage: Message | null;
  editBusy: boolean;
  cancelEdit(): void;
  saveEdit(newText: string): Promise<void>;
  selectionMode: boolean;
  selectedKeys: ReadonlySet<string>;
  selectedMessages: Message[];
  isSelected(msg: Message): boolean;
  toggleSelect(msg: Message): void;
  exitSelection(): void;
  openDeleteSelected(): void;
  deleteSheetMessages: Message[] | null;
  deleteBusy: boolean;
  canDeleteSheetForEveryone: boolean;
  closeDeleteSheet(): void;
  confirmDeleteForEveryone(): Promise<void>;
  confirmDeleteForMe(): void;
  infoMessage: Message | null;
  closeInfo(): void;
  actionError: string;
}

/**
 * Isolated thread-level message action state (edit, delete, multi-select, info)
 * exposing the `MessageActionCallbacks` contract for `MessageContextMenu` and
 * the existing three-dots menu.
 */
export function useMessageActions(
  threadKey: string | null,
  messages: readonly Message[],
): UseMessageActionsResult {
  const runtime = useRuntime();
  const currentAccountId = useSession((state) => state.session?.accountId ?? null);
  const updateMessage = useSession((state) => state.updateMessage);
  const deleteMessageLocal = useSession((state) => state.deleteMessage);

  const [editingMessage, setEditingMessage] = useState<Message | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [deleteSheetMessages, setDeleteSheetMessages] = useState<Message[] | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [infoMessage, setInfoMessage] = useState<Message | null>(null);
  const [actionError, setActionError] = useState("");

  // Reset transient thread UI whenever the thread or active account changes.
  useEffect(() => {
    setEditingMessage(null);
    setEditBusy(false);
    setSelectionMode(false);
    setSelectedKeys(new Set());
    setDeleteSheetMessages(null);
    setDeleteBusy(false);
    setInfoMessage(null);
    setActionError("");
  }, [threadKey, currentAccountId]);

  const selectedMessages = useMemo(() => {
    if (!selectionMode || selectedKeys.size === 0) return [];
    return messages.filter((msg) => !msg.systemEvent && selectedKeys.has(messageKey(msg)));
  }, [messages, selectedKeys, selectionMode]);

  const isSelected = useCallback(
    (msg: Message) => selectedKeys.has(messageKey(msg)),
    [selectedKeys],
  );

  const toggleSelect = useCallback((msg: Message) => {
    if (msg.systemEvent) return;
    const key = messageKey(msg);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const exitSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedKeys(new Set());
  }, []);

  const onEdit = useCallback(
    (msg: Message) => {
      if (!currentAccountId || msg.from !== currentAccountId || msg.deleted || msg.systemEvent) {
        return;
      }
      setSelectionMode(false);
      setSelectedKeys(new Set());
      setActionError("");
      setEditingMessage(msg);
    },
    [currentAccountId],
  );

  const onDelete = useCallback((msgs: Message[]) => {
    const valid = msgs.filter((msg) => !msg.systemEvent);
    if (valid.length === 0) return;
    setActionError("");
    setDeleteSheetMessages(valid);
  }, []);

  const onSelectMultiple = useCallback((msg: Message) => {
    if (msg.systemEvent) return;
    setEditingMessage(null);
    setActionError("");
    setSelectionMode(true);
    setSelectedKeys(new Set([messageKey(msg)]));
  }, []);

  const onInfo = useCallback((msg: Message) => {
    if (msg.systemEvent) return;
    setInfoMessage(msg);
  }, []);

  const cancelEdit = useCallback(() => {
    setEditingMessage(null);
    setActionError("");
  }, []);

  const saveEdit = useCallback(
    async (newText: string) => {
      if (!threadKey || !editingMessage || !currentAccountId) return;
      const trimmed = newText.trim();
      if (!trimmed) return;
      if (trimmed === (editingMessage.text ?? "").trim()) {
        setEditingMessage(null);
        return;
      }
      setEditBusy(true);
      setActionError("");
      try {
        if (runtime.chat.editMessage) {
          const updated = await runtime.chat.editMessage(threadKey, editingMessage, trimmed);
          if (useSession.getState().session?.accountId === currentAccountId) {
            updateMessage(threadKey, updated);
          }
        } else {
          const editedAt = new Date().toISOString();
          const nextRev = (editingMessage.editRev ?? 0) + 1;
          const updated: ChatBubble = {
            ...editingMessage,
            text: trimmed,
            editedAt,
            editRev: nextRev,
          };
          updateMessage(threadKey, updated);
        }
        setEditingMessage(null);
      } catch (cause) {
        setActionError(cause instanceof Error ? cause.message : "Could not edit message.");
      } finally {
        setEditBusy(false);
      }
    },
    [currentAccountId, editingMessage, runtime.chat, threadKey, updateMessage],
  );

  const openDeleteSelected = useCallback(() => {
    if (selectedMessages.length === 0) return;
    setDeleteSheetMessages(selectedMessages);
  }, [selectedMessages]);

  const closeDeleteSheet = useCallback(() => {
    if (deleteBusy) return;
    setDeleteSheetMessages(null);
  }, [deleteBusy]);

  const canDeleteSheetForEveryone = useMemo(
    () => canDeleteAllForEveryone(deleteSheetMessages ?? [], currentAccountId),
    [currentAccountId, deleteSheetMessages],
  );

  const confirmDeleteForEveryone = useCallback(async () => {
    if (!threadKey || !deleteSheetMessages || !currentAccountId) return;
    if (!canDeleteAllForEveryone(deleteSheetMessages, currentAccountId)) return;
    setDeleteBusy(true);
    setActionError("");
    try {
      for (const msg of deleteSheetMessages) {
        if (runtime.chat.deleteMessageForEveryone) {
          const tombstoned = await runtime.chat.deleteMessageForEveryone(threadKey, msg);
          if (useSession.getState().session?.accountId === currentAccountId) {
            updateMessage(threadKey, tombstoned);
          }
        } else {
          deleteMessageLocal(threadKey, msg, "everyone");
        }
      }
      setDeleteSheetMessages(null);
      setSelectionMode(false);
      setSelectedKeys(new Set());
    } catch (cause) {
      setActionError(
        cause instanceof Error ? cause.message : "Could not delete message for everyone.",
      );
    } finally {
      setDeleteBusy(false);
    }
  }, [
    currentAccountId,
    deleteMessageLocal,
    deleteSheetMessages,
    runtime.chat,
    threadKey,
    updateMessage,
  ]);

  const confirmDeleteForMe = useCallback(() => {
    if (!threadKey || !deleteSheetMessages || !currentAccountId) return;
    for (const msg of deleteSheetMessages) {
      if (runtime.chat.deleteMessageForMe) {
        const tombstoned = runtime.chat.deleteMessageForMe(threadKey, msg);
        updateMessage(threadKey, tombstoned);
      } else {
        deleteMessageLocal(threadKey, msg, "me");
      }
    }
    setDeleteSheetMessages(null);
    setSelectionMode(false);
    setSelectedKeys(new Set());
  }, [currentAccountId, deleteMessageLocal, deleteSheetMessages, runtime.chat, threadKey, updateMessage]);

  const closeInfo = useCallback(() => {
    setInfoMessage(null);
  }, []);

  const callbacks = useMemo<MessageActionCallbacks>(
    () => ({ onEdit, onDelete, onSelectMultiple, onInfo }),
    [onDelete, onEdit, onInfo, onSelectMultiple],
  );

  return {
    callbacks,
    editingMessage,
    editBusy,
    cancelEdit,
    saveEdit,
    selectionMode,
    selectedKeys,
    selectedMessages,
    isSelected,
    toggleSelect,
    exitSelection,
    openDeleteSelected,
    deleteSheetMessages,
    deleteBusy,
    canDeleteSheetForEveryone,
    closeDeleteSheet,
    confirmDeleteForEveryone,
    confirmDeleteForMe,
    infoMessage,
    closeInfo,
    actionError,
  };
}
