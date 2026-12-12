import { useState, type FormEvent } from "react";
import { errorMessage } from "./api";
import { Banner } from "./dialog";
import { signIn } from "./session";

export function SignIn() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    try {
      await signIn(String(input.get("token") ?? ""));
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <main className="sign-in">
      <form className="stack" method="post" onSubmit={submit}>
        <h1>Infinite Arms</h1>
        <p>Enter your server’s API token. It stays in memory until you reload or close this tab.</p>
        {!window.isSecureContext ? <p role="alert">Use HTTPS for remote access to protect your token.</p> : null}
        <label className="field">
          API token
          <input type="password" name="token" autoComplete="off" autoFocus required disabled={busy} />
        </label>
        <Banner message={error} />
        <button type="submit" className="primary" disabled={busy}>{busy ? "Checking…" : "Sign in"}</button>
      </form>
    </main>
  );
}
