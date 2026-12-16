# Folio

A PDF bookshelf and reader that you host yourself, on your own Mac. Drop in any book PDF and Folio puts it on a virtual oak shelf with its cover, remembers the exact page you're on, and lays each book out at the best size and shape for your screen. Your phone can open the same shelf over Wi-Fi and pick up on the page you left off. Everything stays on your own devices. No account, no cloud, no tracking.

![Your shelf, with the book you're reading on its own stand](assets/screenshot-shelf.jpg)

![Reading a 6 × 9 novel as a two-page spread](assets/screenshot-reader.jpg)

## Install

You need Python 3.9 or newer. On a Mac it comes with Apple's free Command Line Tools (the installer offers to add them if they're missing). Python from Homebrew or python.org works too.

1. Unzip this folder anywhere, for example in Downloads.
2. Open Terminal and run:

   ```sh
   cd ~/Downloads/folio      # wherever you unzipped it
   ./install.sh
   ```

3. **Folio** appears in your Applications folder (`~/Applications`), so you can open it from Spotlight, Launchpad or the Dock. It starts the local server and opens your library at <http://localhost:2665>.

The app is self-contained, so you can delete the unzipped folder afterwards.

Want Folio running all the time, so the page is always there? Install with `./install.sh --start-at-login`.

**Rather not install anything?** From the folder, run `python3 server.py --open`. Folio runs until you press Ctrl+C.

## Reading

- **Add books** with the Add books button, or drag PDFs anywhere onto the window. Folio copies each one into its library folder (your originals aren't touched), reads its title, author and cover, and skips duplicates.
- **Open a book** by clicking its cover. The book you read most recently sits on its own stand at the top with a Continue reading button. A ribbon hangs from books you're partway through.
- **Your place is remembered** on every page turn, across browsers and restarts. The bottom bar shows your page, percent read, the current chapter and, once Folio has learned your pace, how long is left in the chapter or the book.
- **Contents and bookmarks** live in the sidebar (press T). Bookmarks also appear as small marks on the progress bar.
- **Find** searches the whole book (⌘F) and highlights every match.
- **Page color**: Original, Sepia, or Night (a dark page with light text).
- Right-click a book on the shelf (or use its ⋯ button) to edit its title and author, mark it finished or unread, start over, show the file in Finder, or remove it.

### Ideal fit, the reading ratio for a Mac

Mac screens are wide (16:10 or 16:9) and most books are tall (6 × 9 in is 2:3). Folio's **Ideal** layout works out the best arrangement for the window you have, using each book's real page size and the size of its body text, which it measures from the PDF:

1. **Two pages, like an open book**, when both fit with comfortably sized text. On a wide Mac window this is usually free: the page height sets the size, so a second page costs nothing.
2. **One page at a time** when a spread would shrink the text too much (a half-screen window, say).
3. **Scrolling at a readable size** when even a single whole page would make the text too small, as with a Letter or A4 document on a laptop. Folio enlarges it to about 17 px text and scrolls instead.

Folio rechecks the fit whenever you resize the window or go full screen (press F). Open the layout menu (D) to see a diagram of the current fit and why it was chosen, or to override it for that book with One page, Two pages, Scroll, Fit width or a zoom level. Turn on "Show the first page on its own" if a book's spreads look one page off.

Some examples, using common Mac windows:

| Book | MacBook Air, full screen | Half-screen window | 27-inch display |
|---|---|---|---|
| 6 × 9 in novel | Two pages, ~15 px text | One page, ~13 px | Two pages, ~20 px |
| US Letter report | Two pages, ~12 px | Scroll, ~12 px | Two pages, ~17 px |
| A4 paper | Scroll, ~17 px | Scroll, ~11 px | Two pages, ~14 px |
| 16:9 slides | One slide | One slide | One slide |

### Keyboard and trackpad

| Keys | Action |
|---|---|
| → or Space | Next page |
| ← or ⇧ Space | Previous page |
| Home / End | First / last page |
| T | Contents and bookmarks |
| B | Bookmark this page |
| ⌘F or / | Find (↩ next match, ⇧↩ previous) |
| D | Layout, size and page color |
| + / − / 0 | Zoom in, zoom out, back to fit |
| F | Full screen |
| Esc | Close the open panel, or go back to the shelf |

Swipe sideways on the trackpad (or scroll) to turn a page, pinch to zoom, or click the empty margin beside the page. You can also type a page number into the bottom bar or drag the progress bar.

## Read on your phone

Your Mac already hosts the library, so your phone can open it in its browser. The page you're on stays in sync between the two.

<img src="assets/screenshot-phone.jpg" width="280" alt="A book in Text view on an iPhone">

1. On the Mac, open Settings (the sliders button on the shelf), choose **Set up your phone**, and turn on **Let my phone open this library**.
2. On your phone, connected to the same Wi-Fi, point the camera at the QR code and tap the link. You can also type the address shown there and the 8-digit pairing code.
3. On iPhone, tap Share, then **Add to Home Screen**, to give Folio its own icon and full-screen window. iPhone keeps Home Screen apps separate from Safari, so it asks for the code once more there.

On the phone:

- **Tap** the right or left edge of the page to go forward or back, and the middle to show or hide the controls. **Swipe** sideways to turn pages, and **pinch** to zoom.
- **Text view** is the easiest way to read a book on a small screen. A whole PDF page is tiny on a phone, so Folio shows a **Larger text** button; tap it (or choose Text in the layout menu) to reflow the book's words into one column like an ebook. The A buttons change the size. Pictures and the original page design are hidden in this view; switch back to see them.
- **Layout and page color are remembered separately** on your phone, so reading in Text view at night doesn't change how the book opens on your Mac.
- **Your place follows you.** Open a book on your phone and it starts where you stopped on the Mac. When you come back to the Mac, Folio offers to jump to the page you reached on your phone.
- You can add books from the phone too (the + button opens Files).

Good to know:

- **The Mac has to be on and awake.** "Keep this Mac awake while Folio is open to your phone" is on by default. A MacBook still sleeps when you close the lid. To have Folio running whenever you're logged in, install with `./install.sh --start-at-login`.
- **Away from home:** install [Tailscale](https://tailscale.com) (free for personal use) on the Mac and the phone and sign in to the same account. The setup screen then also lists a Tailscale address that works from anywhere, over an encrypted connection.
- **Only devices you've paired can open your library.** The setup screen lists them, with a Disconnect button for each, and New code makes a fresh pairing code. Turning the switch off closes Folio to your network immediately. On your home Wi-Fi Folio uses plain HTTP, so use it on networks you trust; Tailscale's connection is encrypted.
- If macOS asks whether Python can accept incoming network connections, choose **Allow**.

## Your library

Books, covers and your reading positions are kept in:

```
~/Library/Application Support/Folio
├── books/          your PDFs
├── covers/         cover thumbnails
└── library.json    titles, pages, bookmarks, settings
```

Settings (the sliders button on the shelf) has a Show in Finder button. To back up your library, copy that folder. The log is `~/Library/Logs/Folio.log`.

## Extras

- **A window of its own.** In Safari, open your shelf and choose File › Add to Dock, and name it **Folio Reader**. From then on the Folio app opens your library in that window instead of a browser tab. In Chrome, use the Install button in the address bar.
- **Command line.** `bin/folio` opens Folio; `bin/folio start`, `stop`, `status` and `log` do what they say.
- **Different port or library folder.** Set `FOLIO_PORT` or `FOLIO_DATA`, or pass `--port` / `--data` to `server.py`.
- **An iPad or another computer** works the same way as a phone: pair it from the setup screen. (Running `python3 server.py --host 0.0.0.0` also opens Folio to the network, and prints the pairing code.)

## Uninstall

```sh
./install.sh --uninstall
```

This removes the app and the login item. Your library folder is left in place; delete it yourself if you no longer want your books.

## Troubleshooting

- **"Folio isn't running"** in the browser: open the Folio app again (or run `bin/folio`). Folio stops if you choose Stop Folio in Settings, or when you log out unless you used `--start-at-login`.
- **macOS asks whether Terminal can access Downloads** while installing: allow it, because the installer needs to read the folder.
- **Port 2665 is busy:** Folio picks the next free port automatically. `bin/folio status` shows where it is.
- **A book asks for a password:** it's encrypted. Enter the password each time you open it; Folio never stores it.
- **Text looks soft right after zooming:** pages re-render sharply a moment later.
- **The phone can't reach Folio:** check that it's on the same Wi-Fi as the Mac, that the Mac is awake, and that you allowed Python's incoming connections (System Settings › Network › Firewall › Options). Turning "Let my phone open this library" off and on again also helps after switching networks.
- **The phone shows the pairing screen again:** it was disconnected on the Mac, or it's a different browser or a new Home Screen app. Enter the code from the setup screen.

## How it's built

- `server.py`: a small web server using only Python's standard library. It stores books, serves them with range requests so big PDFs open fast, and saves your place. Unless you turn on phone access it only answers this Mac; either way it rejects requests from other websites and from devices that haven't been paired.
- `static/`: the app itself, written in plain JavaScript and CSS with no build step.
- `static/vendor/pdfjs/`: [PDF.js](https://mozilla.github.io/pdf.js/) 6.5 from Mozilla (Apache 2.0 license), which renders the pages, text selection, links and search.
- `static/vendor/qrcode/`: Kazuhiko Arase's QR Code Generator (MIT license), for the pairing code.
- `bin/folio`: the launcher the app runs. `install.sh` wraps it in a small AppleScript app with Folio's icon.
