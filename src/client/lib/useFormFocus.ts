import { useEffect, useRef, type RefObject } from "react";

/** Puts the keyboard in a form's first field when it opens. */
export function useFocusFirstField<T extends HTMLElement>(): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("input, select, textarea")?.focus();
  }, []);
  return ref;
}

/**
 * Gives the keyboard back when an inline form closes. The button that opened it
 * is off the page while the form is open, so without this focus falls to the top
 * of the page. `open` is the form's key (null when none is open); the button to
 * return to, or something around it, carries `data-opens={key}` inside the ref.
 */
export function useFocusReturn<T extends HTMLElement>(open: string | null): RefObject<T | null> {
  const ref = useRef<T>(null);
  const last = useRef<string | null>(null);
  useEffect(() => {
    const closed = last.current;
    last.current = open;
    if (open !== null || closed === null) return;
    const holder = [...(ref.current?.querySelectorAll<HTMLElement>("[data-opens]") ?? [])].find(
      (el) => el.dataset.opens === closed,
    );
    (holder?.matches("button") ? holder : holder?.querySelector<HTMLElement>("button"))?.focus();
  }, [open]);
  return ref;
}
