# Read a Foundry journal from PWQ

You can read a native multi-page book without installing Monk’s Enhanced Journal or starting a recording. These screenshots use a simulated relay with synthetic pages in the PWQ 0.7.2 browser. The checks below apply to Connector 0.3.3.

## Follow a clue

1. [Pair the correct Foundry account](../README.md#browse-your-world-without-recording) and keep its tab connected. Check the campaign and world before opening the library.
2. Open **Foundry** in PWQ. In the browser open the approved library, then **Journals**. For a book in a pack use **Compendiums** instead.
3. Expand the book, then select a page. Here the watch log in *Harbour records* shows a single bell at midnight. Use **Table of contents** to switch pages within the book.
4. On a narrow screen use **Previous page** and **Next page** to move through the pages you can read. Return to the library to change books.

[![Harbour records with its contents open beside the watch log](images/browser-journal-contents.png)](images/browser-journal-contents.png)

[<img src="images/mobile-journal-page.png" width="320" alt="The same journal with page controls above the text in a phone browser">](images/mobile-journal-page.png)

## When a book appears empty

| What you see | What to check |
| --- | --- |
| A title without prose | An empty first world page keeps its position. Choose the next named page. Image, video and PDF pages are references. Open the originals in Foundry. |
| A page missing for one player | In that player’s Foundry tab use **Configure relay → Check journal visibility**. Confirm persistent Observer access on both entry and page. A temporary reveal is insufficient. |
| Ordinary pasted text missing | Update the module to 0.3.3 or newer and reload the paired tab. Native text pages with only Monk’s inactive appendix marker are readable even without Monk’s installed. PWQ keeps supported emphasis and supplies its own fonts and spacing. |
| An enhanced description missing | Check [sheet types and visibility](../README.md#optional-monks-enhanced-journal). Only the active full GM can read enabled shop and encounter descriptions live. Inventory, private notes and hidden descriptions stay in Foundry. |
| A previously saved page differs from the live page | Reconnect to the original world and account, check access, then [refresh the offline copy](../SNAPSHOTS.md). |

For a reproducible capture use the matching PWQ checkout with a built hybrid portal, test server and local PostgreSQL tools. Run `PWQ_PORTAL_DIR=dist/hybrid node tests/studio/vtt-library.mjs dist/foundry`. Check both images before copying them here. Match their SHA-256 values against the **foundry-browser** and **mobile-foundry** rows of PWQ’s `scripts/tour.csv`, then update `tests/journal-guide.test.mjs` and run `node --test tests/journal-guide.test.mjs`. Never use a live player account for documentation.

## Check a synthetic book after an upgrade

Use a disposable world with a GM and a separate player browser. Start with a standard journal containing an empty opening page, a visible text page with a heading and table, and a GM-only page. Leave Monk’s disabled for the first pass.

- Confirm the player can expand the book, switch from the blank page to the formatted page and return. The private page must not appear in the player’s count, search results or contents.
- Revoke access while the player is reading. The page must disappear. Granting it again should let the player reopen it without a new world pairing.
- With Monk’s installed, repeat the native check. Then compare an enhanced sheet with a visible description to one with the description tab hidden. Only permitted descriptions should appear.

The pictures above demonstrate navigation with fixtures. Run this check separately to verify a particular world and module combination.
