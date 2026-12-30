import { useEffect, useState } from "react";

const DELAY_MS = 200;

/** What is typed, once the typing pauses: what is asked of a server for each letter would be asked for nothing. */
export function useDebounced(value: string): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), DELAY_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return debounced;
}
