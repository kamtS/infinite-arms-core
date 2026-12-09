import { useEffect, useId, useRef } from "react";
import type { ReactNode } from "react";

export function Banner({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="banner" role="alert">
      {message}
    </p>
  );
}

export function Dialog({
  className,
  title,
  subtitle,
  hideTitle = false,
  heading,
  busy = false,
  onClose,
  children
}: {
  className?: string;
  title: string;
  subtitle?: string;
  hideTitle?: boolean;
  heading?: ReactNode;
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = ref.current;
    if (el && !el.open) el.showModal();
    return () => {
      if (el?.open) el.close();
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={className}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="dialog-head">
        <div className="dialog-heading">
          <h2 id={titleId} className={hideTitle ? "sr-only" : "dialog-title"}>
            {title}
          </h2>
          {subtitle ? <p className="dialog-subtitle">{subtitle}</p> : null}
          {heading}
        </div>
        <button type="button" className="ghost" onClick={onClose} disabled={busy}>
          Close
        </button>
      </div>
      <div className="dialog-body">{children}</div>
    </dialog>
  );
}
