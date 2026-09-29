/**
 * Application entry point.
 *
 * Kept deliberately small: providers first (query client, router, toaster),
 * then the route tree. Anything that needs to run once per app - reading the
 * stored theme, announcing the API base in dev - happens here so components can
 * assume the environment is ready.
 */
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";

import { TooltipProvider } from "@/components/ui/Overlays.jsx";

import App from "@/App.jsx";
import { queryClient } from "@/lib/queryClient.js";
import { applyTheme, readStoredTheme } from "@/lib/theme.js";
import "highlight.js/styles/github-dark.css";
import "@/index.css";

// Apply the theme before the first paint so a dark-preference user never sees a
// white flash between HTML load and React mount.
applyTheme(readStoredTheme());

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={250}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </TooltipProvider>
    </QueryClientProvider>
    {/* Top-right toasts, stacked, dismissible; matches the app's dark surface. */}
    <Toaster
      position="top-right"
      theme="dark"
      richColors
      closeButton
      toastOptions={{ duration: 4500, className: "!font-sans" }}
    />
  </React.StrictMode>,
);
