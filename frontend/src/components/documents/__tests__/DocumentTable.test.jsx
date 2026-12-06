/**
 * Row-menu collection submenus (move/copy discoverability): the ⋯ menu must
 * offer Copy to collection ▸ and Move to collection ▸ without opening the
 * drawer first. Copy adds a membership; Move replaces the whole set.
 */
import { describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { DocumentTable } from "@/components/documents/DocumentTable.jsx";
import { makeDocument, renderWithProviders } from "@/test/utils.jsx";

const COLLECTIONS = [
  { id: "c-alpha", name: "Alpha" },
  { id: "c-beta", name: "Beta" },
];

function renderTable(itemOverrides = {}, onSetCollections = vi.fn()) {
  const item = makeDocument({ collection_ids: ["c-alpha"], collection_id: "c-alpha", ...itemOverrides });
  renderWithProviders(
    <DocumentTable
      items={[item]}
      selected={[]}
      artifactKey="id"
      collections={COLLECTIONS}
      collectionNames={{ "c-alpha": "Alpha", "c-beta": "Beta" }}
      onSetCollections={onSetCollections}
      onOpen={vi.fn()}
      onDelete={vi.fn()}
      onRestore={vi.fn()}
      onReindex={vi.fn()}
      onToggleStar={vi.fn()}
      onTagClick={vi.fn()}
      total={1}
    />,
  );
  return { item, onSetCollections };
}

async function openRowMenu() {
  const trigger = screen.getByRole("button", { name: /Actions for Example post/ });
  trigger.focus();
  await userEvent.keyboard("{Enter}");
}

describe("DocumentTable collection submenus", () => {
  it("copies the document into another collection from the row menu", async () => {
    const { item, onSetCollections } = renderTable();
    await openRowMenu();
    await userEvent.hover(screen.getByText("Copy to collection"));
    const beta = await screen.findByRole("menuitem", { name: /Beta/ });
    await userEvent.click(beta);
    expect(onSetCollections).toHaveBeenCalledWith(item, ["c-alpha", "c-beta"]);
  });

  it("moves the document so only the target collection remains", async () => {
    const { item, onSetCollections } = renderTable();
    await openRowMenu();
    await userEvent.hover(screen.getByText("Move to collection"));
    const beta = await screen.findByRole("menuitem", { name: /Beta/ });
    await userEvent.click(beta);
    expect(onSetCollections).toHaveBeenCalledWith(item, ["c-beta"]);
  });

  it("marks the current collection and disables re-copying into it", async () => {
    renderTable();
    await openRowMenu();
    await userEvent.hover(screen.getByText("Copy to collection"));
    const alpha = await screen.findByRole("menuitem", { name: /Alpha/ });
    await waitFor(() => expect(alpha).toHaveAttribute("data-disabled"));
  });
});
