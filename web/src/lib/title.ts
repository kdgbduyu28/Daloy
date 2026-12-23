import { useEffect } from "react";

/** Name the page in the browser tab, which is also what a screen reader announces first. */
export function useTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · Daloy`;
  }, [title]);
}
