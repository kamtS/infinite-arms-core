import { StrictMode, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { authenticationRequired, subscribeToSession } from "./session";
import { SignIn } from "./sign-in";
import { applyClientView, applyTheme, readClientView, readTheme } from "./theme";
import "./styles.css";

function Session() {
  const needsToken = useSyncExternalStore(subscribeToSession, authenticationRequired);
  return needsToken ? <SignIn /> : <App />;
}

// Initialise appearance here so the production server can forbid inline scripts.
applyTheme(readTheme());
applyClientView(readClientView());

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root");

createRoot(root).render(
  <StrictMode>
    <Session />
  </StrictMode>
);
