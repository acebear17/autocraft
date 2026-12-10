import { useCallback, useEffect, useRef, useState } from "react";

export function useMedia(query: string) {
  const [m, setM] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setM(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return m;
}

/** Phones and narrow windows get the stacked single-column layout. */
export const useIsPhone = () => useMedia("(max-width: 767px)");

/** An element's width, kept current as it resizes; 0 until the element mounts. Pass the setter as the element's `ref`. */
export function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [w, setW] = useState(0);
  const ro = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    ro.current?.disconnect();
    ro.current = null;
    if (!el) return;
    setW(el.getBoundingClientRect().width);
    ro.current = new ResizeObserver(([e]) => setW(e!.contentRect.width));
    ro.current.observe(el);
  }, []);
  return [ref, w];
}
