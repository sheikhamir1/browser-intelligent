/**
 * Markdown renderer tests (the docs "read anchor" behaviour).
 *
 * A Markdown table-of-contents link (`[Prerequisites](#prerequisites)`) must
 * scroll to the section on the same page - so headings need a slug `id` and the
 * anchor must NOT get `target="_blank"` (that was the "opens the same page in a
 * new tab" bug). External links keep the new-tab behaviour.
 */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";

import { Markdown } from "@/components/common/Markdown.jsx";

describe("Markdown", () => {
  it("gives headings a slug id and keeps same-page anchors on this page", () => {
    const { container } = render(
      <Markdown content={"## Prerequisites\n\nSee [the prerequisites](#prerequisites)."} />,
    );

    expect(container.querySelector("h2")).toHaveAttribute("id", "prerequisites");

    const anchor = container.querySelector('a[href="#prerequisites"]');
    expect(anchor).toBeInTheDocument();
    expect(anchor).not.toHaveAttribute("target");
  });

  it("opens external links in a new tab", () => {
    const { container } = render(<Markdown content={"[site](https://example.com)"} />);
    expect(container.querySelector('a[href="https://example.com"]')).toHaveAttribute("target", "_blank");
  });
});