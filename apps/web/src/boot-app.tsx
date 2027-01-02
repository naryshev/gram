import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.js";
import { createLiveRuntime } from "./adapters/runtime.js";
import type { AppRuntime } from "./adapters/runtime.js";
import "./styles/app.css";
import "./styles/secondary-screens.css";

export async function bootSignedInApp(root: HTMLElement): Promise<void> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });

  let runtime: AppRuntime;
  if (import.meta.env.DEV && import.meta.env.VITE_GRAM_VERIFY === "1") {
    const { createVerifyRuntime } = await import("./adapters/verify-runtime.js");
    runtime = createVerifyRuntime();
  } else {
    runtime = createLiveRuntime();
  }

  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App runtime={runtime} />
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
}
