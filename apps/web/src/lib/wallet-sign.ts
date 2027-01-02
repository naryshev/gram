import {
  buildBindingText,
  buildDeviceResetText,
  buildRevocationText,
  parseBindingText,
  parseDeviceResetText,
  parseManageDevicesListText,
  parseRevocationText,
  parseWalletSigninMessage,
  type BindingInput,
  type DeviceResetFields,
  type RevocationInput,
} from "@gram/protocol";
import type { WalletSession, WalletSessionKind } from "../adapters/interfaces.js";

export const UNKNOWN_WALLET_SESSION_KIND_MESSAGE = "Unknown wallet session kind.";
export const WALLETCONNECT_TYPED_METHOD_MISSING_MESSAGE =
  "WalletConnect session is missing a typed signing method.";

function sessionKind(session: WalletSession): WalletSessionKind {
  const kind = session.kind;
  if (kind === "walletconnect" || kind === "memory" || kind === "dev") return kind;
  throw new Error(UNKNOWN_WALLET_SESSION_KIND_MESSAGE);
}

function allowsSignMessageFallback(session: WalletSession): boolean {
  const kind = sessionKind(session);
  return kind === "memory" || kind === "dev";
}

function requireWalletConnectMethod<T>(method: T | undefined): T {
  if (!method) throw new Error(WALLETCONNECT_TYPED_METHOD_MISSING_MESSAGE);
  return method;
}

/** Sign a device binding. WalletConnect builds the text; memory wallets sign that same text. */
export async function signWalletBinding(
  session: WalletSession,
  input: BindingInput,
): Promise<{ signatureMapB64url: string; text: string }> {
  if (!allowsSignMessageFallback(session)) {
    return requireWalletConnectMethod(session.signBinding).call(session, input);
  }
  if (session.signBinding) return session.signBinding(input);
  const text = buildBindingText(input);
  const signed = await session.signMessage(text);
  return { ...signed, text };
}

/** Parse a server binding template, then sign the canonical fields. */
export async function signWalletBindingTemplate(
  session: WalletSession,
  template: string,
): Promise<{ signatureMapB64url: string; text: string }> {
  const input = parseBindingText(template);
  if (!input) throw new Error("Device binding text is not canonical.");
  return signWalletBinding(session, input);
}

export async function signWalletRevocation(
  session: WalletSession,
  input: RevocationInput,
): Promise<{ signatureMapB64url: string; text: string }> {
  if (!allowsSignMessageFallback(session)) {
    return requireWalletConnectMethod(session.signRevocation).call(session, input);
  }
  if (session.signRevocation) return session.signRevocation(input);
  const text = buildRevocationText(input);
  const signed = await session.signMessage(text);
  return { ...signed, text };
}

export async function signWalletRevocationText(
  session: WalletSession,
  text: string,
): Promise<{ signatureMapB64url: string; text: string }> {
  const input = parseRevocationText(text);
  if (!input) throw new Error("Device revocation text is not canonical.");
  return signWalletRevocation(session, input);
}

export async function signWalletLogin(
  session: WalletSession,
  messageString: string,
): Promise<{ signatureMapB64url: string }> {
  if (!parseWalletSigninMessage(messageString)) {
    throw new Error("Wallet sign-in requires the canonical v2 challenge message.");
  }
  if (!allowsSignMessageFallback(session)) {
    return requireWalletConnectMethod(session.signLogin).call(session, messageString);
  }
  if (session.signLogin) return session.signLogin(messageString);
  return session.signMessage(messageString);
}

export async function signWalletManageDevices(
  session: WalletSession,
  messageString: string,
): Promise<{ signatureMapB64url: string }> {
  if (!parseManageDevicesListText(messageString) && !parseRevocationText(messageString)) {
    throw new Error("Device management requires a canonical challenge message.");
  }
  if (!allowsSignMessageFallback(session)) {
    return requireWalletConnectMethod(session.signManageDevices).call(session, messageString);
  }
  if (session.signManageDevices) return session.signManageDevices(messageString);
  return session.signMessage(messageString);
}

export async function signWalletDeviceReset(
  session: WalletSession,
  input: DeviceResetFields,
): Promise<{ signatureMapB64url: string; text: string }> {
  if (!allowsSignMessageFallback(session)) {
    return requireWalletConnectMethod(session.signDeviceReset).call(session, input);
  }
  if (session.signDeviceReset) return session.signDeviceReset(input);
  const text = buildDeviceResetText(input);
  if (!parseDeviceResetText(text)) throw new Error("Device reset text is not canonical.");
  const signed = await session.signMessage(text);
  return { ...signed, text };
}
