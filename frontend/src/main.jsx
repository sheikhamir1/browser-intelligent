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
import { applyTheme, readStoredTheme, themeMeta } from "@/lib/theme.js";
import "@/index.css";

// Apply the theme before the first paint so a user never sees a flash between
// HTML load and React mount. index.html runs an equivalent inline script even
// earlier (before the CSS request resolves); this keeps the two in sync when a
// value was stored between the two.
const initialTheme = applyTheme(readStoredTheme(), { persist: false });

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={250}>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </TooltipProvider>
    </QueryClientProvider>
    {/* Top-right toasts, stacked, dismissible. `theme` follows the active scheme
        so toasts are not white-on-dark in Daylight or black-on-black in Contrast. */}
    <Toaster
      position="top-right"
      theme={themeMeta(initialTheme).scheme === "light" ? "light" : "dark"}
      richColors
      closeButton
      toastOptions={{ duration: 4500, className: "!font-sans" }}
    />
  </React.StrictMode>,
);
