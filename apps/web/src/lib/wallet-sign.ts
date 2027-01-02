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
import type { WalletSession, WalletSignOptions } from "../adapters/interfaces.js";

/** Sign a device binding. WalletConnect builds the text; memory wallets sign that same text. */
export async function signWalletBinding(
  session: WalletSession,
  input: BindingInput,
): Promise<{ signatureMapB64url: string; text: string }> {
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
  options?: WalletSignOptions,
): Promise<{ signatureMapB64url: string }> {
  if (!parseWalletSigninMessage(messageString)) {
    throw new Error("Wallet sign-in requires the canonical v2 challenge message.");
  }
  if (session.signLogin) return session.signLogin(messageString, options);
  return session.signMessage(messageString);
}

export async function signWalletManageDevices(
  session: WalletSession,
  messageString: string,
): Promise<{ signatureMapB64url: string }> {
  if (!parseManageDevicesListText(messageString) && !parseRevocationText(messageString)) {
    throw new Error("Device management requires a canonical challenge message.");
  }
  if (session.signManageDevices) return session.signManageDevices(messageString);
  return session.signMessage(messageString);
}

export async function signWalletDeviceReset(
  session: WalletSession,
  input: DeviceResetFields,
): Promise<{ signatureMapB64url: string; text: string }> {
  if (session.signDeviceReset) return session.signDeviceReset(input);
  const text = buildDeviceResetText(input);
  if (!parseDeviceResetText(text)) throw new Error("Device reset text is not canonical.");
  const signed = await session.signMessage(text);
  return { ...signed, text };
}
