import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App.js";
import { createLiveRuntime } from "./adapters/runtime.js";
import "./styles/app.css";

export function bootSignedInApp(root: HTMLElement): void {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });

  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <App runtime={createLiveRuntime()} />
        </BrowserRouter>
      </QueryClientProvider>
    </StrictMode>,
  );
}
