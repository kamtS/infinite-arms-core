import { useState } from "react";
import type { FormEvent } from "react";
import { api, errorMessage } from "./api";
import { Banner, Dialog } from "./dialog";

export function BoardModal({
  productSlug,
  onClose,
  onCreated
}: {
  productSlug: string;
  onClose: () => void;
  onCreated: (boardId: string) => Promise<void> | void;
}) {
  const [name, setName] = useState("");
  const [prefix, setPrefix] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const nextName = name.trim();
    const nextPrefix = prefix.trim();
    if (!nextName) {
      setError("Add a name for the board.");
      return;
    }
    if (!nextPrefix) {
      setError("Add a folder, for example src/checkout/.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const created = await api.createBoard(productSlug, {
        name: nextName,
        filter: { any: [{ pathPrefix: nextPrefix }] },
        verify: []
      });
      await onCreated(created.id);
    } catch (err) {
      setError(errorMessage(err));
      setSaving(false);
    }
  }

  return (
    <Dialog className="modal" title="New feature board" busy={saving} onClose={onClose}>
      <form className="stack" onSubmit={(event) => void submit(event)}>
        <Banner message={error} />
        <label className="field">
          Name
          <input value={name} onChange={(event) => setName(event.target.value)} autoFocus required />
        </label>
        <label className="field">
          Folder
          <input
            value={prefix}
            onChange={(event) => setPrefix(event.target.value)}
            placeholder="src/checkout/"
            autoComplete="off"
            required
          />
        </label>
        <p className="hint">Cards whose paths start with this folder show up here, along with the global board.</p>
        <button type="submit" className="primary" disabled={saving}>
          {saving ? "Creating…" : "Create board"}
        </button>
      </form>
    </Dialog>
  );
}
