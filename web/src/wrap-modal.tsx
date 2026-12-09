import { useState } from "react";
import type { FormEvent } from "react";
import { api, errorMessage } from "./api";
import { Banner, Dialog } from "./dialog";

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function WrapModal({
  busy,
  onClose,
  onCreated
}: {
  busy?: boolean;
  onClose: () => void;
  onCreated: (slug: string) => Promise<void> | void;
}) {
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [checkout, setCheckout] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("main");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const nextSlug = slug.trim();
    const nextName = name.trim();
    const nextRepo = repo.trim();
    const nextCheckout = checkout.trim();
    const nextBranch = defaultBranch.trim();
    if (!SLUG_RE.test(nextSlug)) {
      setError("Use a lowercase slug, like acme-storefront.");
      return;
    }
    if (!nextName) {
      setError("Add a display name.");
      return;
    }
    if (!REPO_RE.test(nextRepo)) {
      setError("Repository must look like owner/name.");
      return;
    }
    if (!nextCheckout.startsWith("/")) {
      setError("Checkout must be an absolute path.");
      return;
    }
    if (!nextBranch) {
      setError("Add the default branch.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const created = await api.wrapProduct({
        slug: nextSlug,
        name: nextName,
        repo: nextRepo,
        checkout: nextCheckout,
        defaultBranch: nextBranch
      });
      await onCreated(created.slug);
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  }

  return (
    <Dialog className="modal" title="Wrap new product" busy={saving || busy} onClose={onClose}>
      <form className="stack" onSubmit={(event) => void submit(event)}>
        <p className="hint">This writes a config file and opens the global board.</p>
        <Banner message={error} />
        <label className="field">
          Slug
          <input value={slug} onChange={(event) => setSlug(event.target.value)} autoComplete="off" placeholder="acme-storefront" required />
        </label>
        <label className="field">
          Display name
          <input value={name} onChange={(event) => setName(event.target.value)} autoComplete="off" placeholder="Acme Storefront" required />
        </label>
        <label className="field">
          Repository
          <input value={repo} onChange={(event) => setRepo(event.target.value)} autoComplete="off" placeholder="acme-org/acme-storefront" required />
        </label>
        <label className="field">
          Checkout
          <input value={checkout} onChange={(event) => setCheckout(event.target.value)} autoComplete="off" placeholder="/path/to/acme-storefront" required />
        </label>
        <label className="field">
          Default branch
          <input value={defaultBranch} onChange={(event) => setDefaultBranch(event.target.value)} autoComplete="off" required />
        </label>
        <button type="submit" className="primary" disabled={saving}>
          {saving ? "Wrapping…" : "Wrap product"}
        </button>
      </form>
    </Dialog>
  );
}
