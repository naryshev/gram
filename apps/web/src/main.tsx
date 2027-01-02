import "./polyfills.js";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.js";
import { createLiveRuntime } from "./adapters/runtime.js";
import type { AppRuntime } from "./adapters/runtime.js";
import "./styles/app.css";
import { sendFrameDiagnostics } from "./lib/frame-diagnostics.js";

sendFrameDiagnostics();

const root = document.getElementById("root");
if (!root) {
  throw new Error("Gram could not find the #root element");
}

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

async function resolveRuntime(): Promise<AppRuntime> {
  if (import.meta.env.DEV && import.meta.env.VITE_GRAM_VERIFY === "1") {
    const { createVerifyRuntime } = await import("./adapters/verify-runtime.js");
    return createVerifyRuntime();
  }
  return createLiveRuntime();
}

const runtime = await resolveRuntime();

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App runtime={runtime} />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
