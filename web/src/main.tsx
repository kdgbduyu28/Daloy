import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App";
import { isWaking } from "./api/client";
import { AuthProvider } from "./auth/AuthProvider";
import "./index.css";

const qc = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 10_000, retry: (count, err) => isWaking(err) && count < 3, refetchOnWindowFocus: true },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <AuthProvider>
          <App />
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
