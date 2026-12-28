import { createContext, useContext, type MouseEvent } from "react";

export type MobileThreadBackHandler = (event?: MouseEvent<HTMLElement>) => boolean;

export const MobileThreadContext = createContext<MobileThreadBackHandler | null>(null);

/**
 * Returns a callback to trigger the smooth mobile thread pop-out transition.
 * Returns true if the transition intercepted navigation (caller should not navigate immediately).
 */
export function useMobileThreadBack(): MobileThreadBackHandler | null {
  return useContext(MobileThreadContext);
}
