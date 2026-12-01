/**
 * Debounce a value (used by the library search box).
 *
 * Debouncing the *value* rather than the handler means the input stays fully
 * controlled and instant to type in, while only the derived value that feeds the
 * query key is delayed - the usual way to avoid a request per keystroke without
 * the "laggy text field" bug you get from debouncing onChange.
 */
import { useEffect, useState } from "react";

export function useDebounced(value, delay = 300) {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debounced;
}

/**
 * Debounced *callback* for actions (mutate-on-blur, save-on-stop). `flush` lets a
 * form submit force the pending call immediately.
 */
export function useDebouncedCallback(delay = 400) {
  const [timer, setTimer] = useState(null);
  useEffect(
    () => () => {
      if (timer) clearTimeout(timer);
    },
    [timer],
  );

  return {
    run(callback, ...args) {
      if (typeof callback !== "function") throw new TypeError("useDebouncedCallback.run: callback is required");
      if (timer) clearTimeout(timer);
      setTimer(setTimeout(() => callback(...args), delay));
    },
    flush(callback, ...args) {
      if (typeof callback !== "function") throw new TypeError("useDebouncedCallback.flush: callback is required");
      if (timer) clearTimeout(timer);
      setTimer(null);
      return callback(...args);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      setTimer(null);
    },
  };
}
