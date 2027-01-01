# StickyColumns

A standalone sticky-note board for organizing tasks. Add, rename, color, and reorder up to 10 columns. Edit notes, drag them between columns, switch themes, and import or export a board as JSON. Columns have a fixed width and shrink only on very narrow screens. The available board width limits new columns. Existing columns wrap onto additional rows when space is tight.

## Use the board

Click a column title or note text to edit it. Use **Reorder columns** on touch-first devices or reach it with Tab on desktop. Use **Change Status** to move a note with a keyboard or touch. Desktop drag-and-drop also works. Deleting a populated column asks for confirmation.

## Run offline

Download `StickyColumns.zip` from the [release page](https://github.com/ShashidharSM/StickyColumns/releases) when available, then extract it and open `StickyColumns.html` directly in your browser. The package includes the HTML, the MIT license, and a short usage guide. The app runs offline without installation, a server, or a build. The footer link opens an external site when clicked.

Board data and theme preferences use browser storage. Keep the file at the same location and use JSON exports for backups and transfers. Storage availability depends on your browser settings. If a save fails, export a copy before closing the page. If saved data cannot be read, the app protects the stored data and offers a download of the original when available. Import a valid backup to resume saving.

Note text saves when you leave the editor or press Ctrl/Cmd+Enter. When the editing tab closes or reloads, open **Recover note drafts** to copy a draft or restore it as a new note. If you close a tab before its board saves, open **Recover pending board saves** to resume or download the pending copy. When a tab reports a save conflict, export its board before reloading. Simultaneous saves are serialized where Web Locks are available. Other browsers still autosave and check for stale data, but that check can miss simultaneous writes. Following an abrupt exit, those browsers can take up to five minutes to offer recovery.

Pending saves use a compact revision where Web Crypto is available. Other browsers may need more storage for recovery. If the app warns that it could not back up a pending save, export the board before closing the tab.

## Import and export

Importing a valid file prompts before replacing the current board. Invalid or cancelled imports preserve the current board. JSON files can be up to 2 MiB, with at most 10 columns and 1,000 notes total. Column names allow 256 characters, note text 10,000, and IDs 128. Lengths use JavaScript string units. Exports are plain JSON and may contain private notes.

For valid legacy boards over those limits, **Preview recovery exports** can prepare numbered, importable parts from up to 16 MiB, 100 columns, and 10,000 notes. The preview shows five parts at a time. Long notes are split into consecutive notes, and full titles that exceed the title limit are included as note text. Parts import individually. The original remains available to download if the preview reaches a limit.

The recovery preview also repairs older saved boards that wrapped a known color in an array. It lists the conversion and keeps the original available. Import the repaired copy to resume saving.

## Build and package

Install Node.js and npm, then run `npm ci`. Run `npm run build` to generate `dist/StickyColumns.html` from `src/`. You can open that file directly to try the build.

Run `npm test` for data and storage regressions, `npm run build:check` to check the HTML without writing it, and `npm run security:scan` for local freshness, security, and dependency integrity checks.

With the `zip` command installed, run `npm run package` to build `dist/StickyColumns.zip`. The archive contains only `StickyColumns.html`, `LICENSE`, and the usage guide as `README.md`. Generated files stay in `dist/`, outside Git.

To publish a release, push a new version tag such as `v1.0.1` from the updated `main` branch. GitHub Actions runs the tests, builds and checks the ZIP, and attaches it to a new release after the checks pass. See the [release workflow](.github/workflows/release.yml).

## License

MIT © 2025 Shashi Sreedhara
