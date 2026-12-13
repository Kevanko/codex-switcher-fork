import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

export function dismissAfterFade(element: HTMLElement | null, onClose: () => void) {
  if (!element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    onClose();
    return;
  }
  if (element.hasAttribute("data-closing")) return;
  element.dataset.closing = "";
  const animation = element.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, fill: "forwards" });
  void animation.finished.then(() => {
    if (!element.isConnected) return;
    onClose();
    // Some views keep the element mounted when dismissal becomes unavailable.
    delete element.dataset.closing;
    animation.cancel();
  }).catch(() => {});
}

export function ModalDialog({ label, onClose, children, account = false }: {
  account?: boolean;
  label: string;
  onClose: () => void;
  children: ReactNode | ((dismiss: () => void) => ReactNode);
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const dismiss = () => account ? onClose() : dismissAfterFade(ref.current, onClose);

  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  return (
    <dialog
      ref={ref}
      className={account ? "config-panel add-account-panel" : "config-panel"}
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      {typeof children === "function" ? children(dismiss) : children}
    </dialog>
  );
}

export type DialogAction = {
  title: string;
  confirm: string;
  danger?: boolean;
  field?: { label: string; initial: string };
  run: (value: string) => void;
};

export function ActionDialog({ action, cancel, onClose }: {
  action: DialogAction;
  cancel: string;
  onClose: () => void;
}) {
  const [value, setValue] = useState(action.field?.initial ?? "");
  return (
    <ModalDialog label={action.title} onClose={onClose}>
      {(dismiss) => <>
      <div className="config-header"><h2>{action.title}</h2></div>
      <form className="config-body" onSubmit={(event) => {
        event.preventDefault();
        if (action.field && !value.trim()) return;
        onClose();
        action.run(value.trim());
      }}>
        {action.field && <label>
          {action.field.label}
          <input className="ui-input" autoFocus required value={value} onChange={(event) => setValue(event.target.value)} />
        </label>}
        <div className="modal-footer">
          <button type="button" className="btn btn--ghost btn--md" autoFocus={!action.field} onClick={dismiss}>{cancel}</button>
          <button type="submit" className={"btn btn--md " + (action.danger ? "btn--danger" : "btn--primary")} disabled={Boolean(action.field && !value.trim())}>
            {action.confirm}
          </button>
        </div>
      </form>
      </>}
    </ModalDialog>
  );
}
