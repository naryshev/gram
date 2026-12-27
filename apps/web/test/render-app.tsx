import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { App } from "../src/App.js";
import type { AppRuntime } from "../src/adapters/runtime.js";
import { composerRuntime } from "./composer-runtime.js";

export function renderApp(path: string, runtime: AppRuntime = composerRuntime()): RenderResult {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App runtime={runtime} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
