/**
 * Bookmark-folder import tests (U-EXT-05).
 * Run: node --test extension/tests/bookmarks.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { collectUrls, countUrls, flattenFolders, folderToNetscapeHtml, getBookmarkTree } from "../shared/bookmarks.js";

const TREE = [
  {
    id: "0",
    title: "",
    children: [
      {
        id: "1",
        title: "Bookmarks bar",
        children: [
          {
            id: "10",
            title: "Docs",
            children: [
              { id: "11", title: 'A & B "quoted" <tag>', url: "https://example.com/a?x=1&y=2" },
              { id: "12", title: "Same URL again", url: "https://example.com/a?x=1&y=2" },
              { id: "13", title: "Local settings", url: "chrome://settings" },
              { id: "14", title: "Relative", url: "/not-a-url" },
            ],
          },
          { id: "15", title: "Empty", children: [] },
          { id: "16", title: "Example org", url: "https://example.org/" },
        ],
      },
    ],
  },
];

test("flattenFolders skips the root pseudo-folder and counts unique http(s) links", () => {
  const folders = flattenFolders(TREE);
  assert.deepEqual(
    folders.map((folder) => [folder.id, folder.title, folder.depth, folder.urlCount]),
    [
      ["1", "Bookmarks bar", 0, 2],
      ["10", "Docs", 1, 1],
      ["15", "Empty", 1, 0],
    ],
  );
  assert.deepEqual(folders[1].path, ["Bookmarks bar", "Docs"]);
});

test("collectUrls/countUrls ignore non-http schemes and duplicates", () => {
  const docs = flattenFolders(TREE).find((folder) => folder.id === "10");
  const node = TREE[0].children[0].children[0];
  assert.equal(docs.urlCount, 1);
  assert.equal(countUrls(node), 1);
  assert.deepEqual(collectUrls(node), ["https://example.com/a?x=1&y=2"]);
});

test("folderToNetscapeHtml escapes titles/URLs and emits the Netscape structure", () => {
  const docs = TREE[0].children[0].children[0];
  const html = folderToNetscapeHtml(docs);
  assert.match(html, /^<!DOCTYPE NETSCAPE-Bookmark-file-1>/);
  assert.match(html, /<DT><H3>Docs<\/H3>/);
  assert.match(html, /<DL><p>/);
  assert.match(html, /HREF="https:\/\/example\.com\/a\?x=1&amp;y=2"/);
  assert.match(html, />A &amp; B &quot;quoted&quot; &lt;tag&gt;<\/A>/);
  assert.equal((html.match(/<A HREF=/g) ?? []).length, 1, "duplicate URL emitted once");
  assert.doesNotMatch(html, /chrome:\/\/settings/);
  assert.doesNotMatch(html, /not-a-url/);
});

test("folderToNetscapeHtml keeps nested folders so the backend can tag them", () => {
  const bar = TREE[0].children[0];
  const html = folderToNetscapeHtml(bar);
  const docsIndex = html.indexOf("<DT><H3>Docs</H3>");
  const emptyIndex = html.indexOf("<DT><H3>Empty</H3>");
  assert.ok(docsIndex > 0 && emptyIndex > docsIndex);
  assert.match(html, /HREF="https:\/\/example\.org\/"/);
});

test("filterUrl can veto links (client-side never-save list)", () => {
  const node = TREE[0].children[0];
  const html = folderToNetscapeHtml(node, { filterUrl: (url) => !url.includes("example.org") });
  assert.doesNotMatch(html, /example\.org/);
  assert.match(html, /example\.com/);
});

test("getBookmarkTree fails clearly when the API is absent", async () => {
  await assert.rejects(getBookmarkTree(), /bookmarks API is unavailable/i);
});
