import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./ui/App";
import { I18nProvider } from "./i18n";
import "./styles.css";

// After a deploy replaces hashed chunks, an already-open tab may request a retired chunk.
// Reload at most once every 30 seconds so the browser picks up the fresh index.html without looping.
const CHUNK_RELOAD_KEY = "prism:chunk-reload-at";
window.addEventListener("vite:preloadError", (event) => {
  event.preventDefault();
  try {
    const now = Date.now();
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || "0");
    if (now - last > 30_000) {
      sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
      window.location.reload();
    }
  } catch {
    window.location.reload();
  }
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <I18nProvider><App /></I18nProvider>
    </BrowserRouter>
  </StrictMode>,
);
