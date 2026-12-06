import { useEffect, useId, useRef, useState } from "react";
import { Modal } from "./ui";
import { findSelection, paragraphSelection, sentenceSelection } from "../lib/reply";
import "./QuoteSelectionSheet.css";

/** How long a selection rests before screen readers hear its size, so dragging a handle stays quiet. */
const ANNOUNCE_DELAY = 400;

/** A native text control gives touch handles and keyboard selection the same behavior. */
export function QuoteSelectionSheet({ text, initialSelection, onClose, onQuote }: { text: string; initialSelection?: string; onClose: () => void; onQuote: (selection: string) => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const instruction = useId();
  const emptyHint = useId();
  const count = selection.length;
  const update = () => {
    const node = field.current;
    setSelection(node ? node.value.slice(node.selectionStart, node.selectionEnd).trim() : "");
  };
  const pick = (range: [number, number] | null) => {
    const node = field.current;
    if (!node || !range) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(range[0], range[1]);
    update();
  };
  // Open on a text control, already holding the part of the message the user selected.
  useEffect(() => {
    const node = field.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    const range = initialSelection ? findSelection(text, initialSelection) : null;
    if (!range) { node.setSelectionRange(0, 0); return; }
    node.setSelectionRange(range[0], range[1]);
    setSelection(text.slice(range[0], range[1]).trim());
  }, []);
  useEffect(() => {
    const changed = () => { if (document.activeElement === field.current) update(); };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  }, []);
  // One announcement per pause: moving a handle must not narrate every character.
  useEffect(() => {
    const timer = window.setTimeout(() => setAnnouncement(count ? `${count} character${count === 1 ? "" : "s"} selected` : "No text selected"), ANNOUNCE_DELAY);
    return () => window.clearTimeout(timer);
  }, [count]);
  const caret = () => field.current?.selectionEnd ?? 0;
  return <Modal title="Reply to part" onClose={onClose} initialFocus={field} className="quote-selection-sheet">
    <p id={instruction} className="quote-selection-instruction">Select the text you want to reply to. Use touch handles, or Shift + arrow keys.</p>
    <div className="quote-selection-quick" role="group" aria-label="Quick selection">
      <button type="button" onClick={() => pick(sentenceSelection(text, caret()))}>Sentence</button>
      <button type="button" onClick={() => pick(paragraphSelection(text, caret()))}>Paragraph</button>
      <button type="button" onClick={() => pick([0, text.length])}>All</button>
    </div>
    <textarea ref={field} className="quote-selection-text" aria-label="Message text to select" aria-describedby={instruction} inputMode="none" readOnly value={text}
      onSelect={update} onKeyUp={update} onPointerUp={update}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey) || !selection) return;
        event.preventDefault();
        onQuote(selection);
      }} />
    <div className="quote-selection-footer">
      <p className="quote-selection-preview">{selection || "No text selected"}</p>
      <span className="sr-only" aria-live="polite">{announcement}</span>
      <span id={emptyHint} className="sr-only">No text selected</span>
      <div>
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="button" disabled={!selection} aria-describedby={selection ? undefined : emptyHint} onClick={() => onQuote(selection)}>Quote selection</button>
      </div>
    </div>
  </Modal>;
}
