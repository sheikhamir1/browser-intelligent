/**
 * Subscribe to a CSS media query from React.
 *
 * The app shell swaps between a desktop two-panel layout and a mobile
 * drawer layout at the `lg` breakpoint. Doing that with a hook (instead of
 * `hidden lg:flex` classes) keeps the panel tree stable per breakpoint: the
 * resizable panels are only mounted where they are actually usable, so a
 * `display: none` panel can never hold on to flex space it should not have.
 */
import { useEffect, useState } from "react";

export function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => (typeof window === "undefined" ? false : window.matchMedia(query).matches));

  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = (event) => setMatches(event.matches);
    // Read once more on mount: the query may have changed between render and effect.
    setMatches(list.matches);
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

export default useMediaQuery;