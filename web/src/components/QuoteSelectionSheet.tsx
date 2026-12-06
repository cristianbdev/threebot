import { useEffect, useRef, useState } from "react";
import { Modal } from "./ui";
import "./QuoteSelectionSheet.css";

/** A native text control gives touch handles and keyboard selection the same behavior. */
export function QuoteSelectionSheet({ text, onClose, onQuote }: { text: string; onClose: () => void; onQuote: (selection: string) => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState("");
  const update = () => {
    const node = field.current;
    setSelection(node ? node.value.slice(node.selectionStart, node.selectionEnd).trim() : "");
  };
  useEffect(() => {
    const changed = () => { if (document.activeElement === field.current) update(); };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, []);
  return <Modal title="Quote part" onClose={onClose} className="quote-selection-sheet">
    <p className="quote-selection-instruction">Select the text you want to quote.</p>
    <textarea ref={field} className="quote-selection-text" aria-label="Message text to select" readOnly value={text} onSelect={update} onKeyUp={update} onPointerUp={update} />
    <div className="quote-selection-footer">
      <p aria-live="polite">{selection || "No text selected"}</p>
      <div><button type="button" onClick={onClose}>Cancel</button><button type="button" disabled={!selection} onClick={() => onQuote(selection)}>Quote selection</button></div>
    </div>
  </Modal>;
}
