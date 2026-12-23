/**
 * What an experienced person knows about getting around a computer.
 *
 * Two parts, split by what they cost. `osKnowHow` and BROWSER_KNOW_HOW ride the system
 * prompt while Copilot is on, so they hold only what is true everywhere. A tip about one
 * app or site is given once, with the first look at it (tools/computer.ts): knowing that
 * Google Sheets draws its own cells is worth a line there and nothing anywhere else.
 *
 * All of it is our own text, picked by an exact bundle id or host name. A page can't
 * choose what is said here.
 */

import { isBrowserApp } from "./browser.ts";
import type { ElementsResult } from "./helper.ts";

export const BROWSER_KNOW_HOW = [
  "Browsing: use `browser`, never the toolbar by hand. Go straight to where the answer is: an address you know, or a site's own search address, beats clicking through its front page.",
  "Every look in a browser shows the page's address and its open tabs. If what you need is already open, go to that `tab`; don't open it again, and leave the user's other tabs alone. Use `new_tab` when they will want this page back.",
  "To find, read or compare anything, `browser` read: it is instant and gives the whole page, so don't scroll and look. Give it `text` for one fact on a long page. Then click a link by its words, in the same call as what comes next. Scroll only to load more of an endless list, then read again.",
  "Forms: `fill` every field and click the choices in one call, look once, then submit and read the page for the words that say it worked. Drop-downs: click it, then click the choice by its `label`. A search box: `fill`, then key return.",
  "In the way: for a cookie notice press the choice that shares least (Reject all, Only necessary) and carry on. Close newsletter and app pop-ups. A browser asking for location, camera, notifications or to save a password is the user's to answer. So are captchas and sign-in pages: say what is needed and wait for them.",
  "If a page is wrong, empty or an error: read it, then back or reload once, then another way there. Don't press the same thing a third time.",
];

/** Wayland gives no app the windows of another: there the helper sees pixels and sends keys. */
const BY_HAND =
  "controls can't be listed here, so `label`, `open` by name, `menu`, `window` and browser read and tab don't work: go by the picture and the keyboard. Browser go, new_tab, close_tab, back, forward and reload do work.";

/** A Wayland desktop, where the Linux helper can't read other apps' windows. */
export function isWaylandSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland";
}

/** What is true of the operating system this is running on. */
export function osKnowHow(platform: string = process.platform, wayland: boolean = isWaylandSession()): string {
  if (platform === "darwin") {
    return (
      "Mac: in any open or save dialog cmd+shift+g takes a full path, then return twice. return presses a dialog's blue button, escape cancels. cmd+` goes round an app's windows, cmd+w closes a window or tab. " +
      "In Finder cmd+shift+g goes to a folder, return renames, cmd+down opens, cmd+shift+n makes a folder. For a setting, open \"System Settings\" and `fill` its Search field. An app's Help menu searches its menus."
    );
  }
  if (platform === "win32") {
    return (
      "Windows: shortcuts use ctrl, not cmd; cmd is the Windows key, and cmd+l locks the computer. `open` by name starts an app from the Start menu; `window` places one. " +
      "`menu` doesn't work here: use the app's shortcut, or alt and the underlined letters. alt+tab switches, alt+f4 closes, cmd+e opens Explorer, cmd+i Settings. " +
      "In an open or save dialog type the full path as the file name. In Explorer alt+d is the address bar, f2 renames. tab and shift+tab move between fields."
    );
  }
  if (!wayland) {
    return (
      "Linux: shortcuts use ctrl, not cmd; cmd is the super key, and cmd+l locks the computer. `open` by name starts an app; `window` places one. " +
      "`menu` doesn't work here: use the app's shortcut, or f10 or alt and the underlined letters. alt+tab switches, alt+f4 closes. " +
      "An app started before Copilot may show no controls: go by the picture, or close and open it again. " +
      "In an open or save dialog, and in the file manager, ctrl+l takes a full path. tab and shift+tab move between fields."
    );
  }
  return (
    `Linux: ${BY_HAND} cmd is the super key. alt+f2, then an app's command name, then return starts it; on GNOME cmd+s searches. alt+tab switches, alt+f4 closes, cmd with an arrow places a window. ` +
    "In an open or save dialog, and in the file manager, ctrl+l takes a full path. tab and shift+tab move between fields."
  );
}

const DRAWN = "It draws its own content, so the words on it are not in the list or in `read`: go by the picture, the keyboard and its menus.";

/** By site: the host, or the host and the start of the path. Longest match wins. */
const SITES: Record<string, string> = {
  "docs.google.com/document": `Google Docs. ${DRAWN} To read a document whole, go to its address with /mobilebasic in place of /edit, then back. option+/ (alt+/) searches the menus.`,
  "docs.google.com/spreadsheets": `Google Sheets. ${DRAWN} To reach a cell click the name box at the left end of the formula bar, type B7, return. Type, then tab goes right and return goes down. The formula bar shows what the chosen cell really holds.`,
  "docs.google.com/presentation": `Google Slides. ${DRAWN} option+/ (alt+/) searches the menus, ctrl+m adds a slide.`,
  "mail.google.com": "Gmail. Its search box takes from:, to:, subject:, has:attachment, newer_than:7d, in:anywhere. An address ending #search/words goes straight to results. A message being written is a box over the page with To, Subject and Message Body fields.",
  "calendar.google.com": "Google Calendar. /calendar/r/week/2026/3/14 (or day, month) goes to a date, /calendar/r/eventedit starts an event with every field on one page.",
  "drive.google.com": "Google Drive. One click selects, two open. /drive/search?q=words searches.",
  "youtube.com": "YouTube. /results?search_query=words searches. With a video: k plays and pauses, j and l go 10 seconds, f is full screen, m mutes, and &t=90s starts there. The transcript is under “…more” in the description.",
  "google.com/maps": "Google Maps. The map is a picture, the panel beside it is readable. /maps/dir/From/To gives directions, /maps/search/words searches.",
  "github.com": "GitHub. In a repository t finds a file by name, and /issues?q=words, /pulls, /releases and /search?q=words&type=code are quicker than the menus.",
  "x.com": "X. /search?q=words&f=live searches newest first. Posts load as you scroll and old ones are dropped: read as you go.",
  "linkedin.com": "LinkedIn. /search/results/all/?keywords=words searches. Lists load as you scroll.",
  "reddit.com": "Reddit. /search/?q=words searches, /r/name/search/?q=words&restrict_sr=1 inside one community.",
  "amazon.com": "Amazon. /s?k=words searches. Read the product page for price, seller and delivery before comparing. Add to cart is fine, buying is the user's yes.",
  "figma.com": `Figma. ${DRAWN} cmd+/ or cmd+k (ctrl) runs any command by name, shift+1 fits everything on screen.`,
  "canva.com": `Canva. The panels are readable, the design is a picture.`,
  "notion.so": "Notion. cmd+k (ctrl+k) finds any page by name. In a page / adds a block.",
  "web.whatsapp.com": "WhatsApp. Search finds a chat by name. return sends, shift+return is a new line.",
  "app.slack.com": "Slack. cmd+k (ctrl+k) goes to any person or channel by name. return sends, shift+return is a new line.",
};

const APPS: Record<string, string> = {
  "com.apple.finder": "Finder. `open` with a path goes straight to a folder. cmd+f searches, cmd+i shows details, space previews, cmd+delete moves to the trash.",
  "com.apple.systempreferences": "System Settings. The Search field at the top left finds any setting by name. Changing permissions, passwords or security is the user's yes.",
  "com.apple.mail": "Mail. cmd+n writes a message, cmd+option+f searches, cmd+r replies, cmd+shift+r replies to all.",
  "com.apple.MobileSMS": "Messages. cmd+n starts a message: type the name, return, then tab to the text. return sends.",
  "com.apple.Notes": "Notes. cmd+n makes a note, cmd+option+f searches all of them, and the first line is the title.",
  "com.apple.iCal": "Calendar. cmd+n takes a whole event in words (“Lunch with Ana Friday 1pm”), cmd+shift+t goes to a date, cmd+1 to 4 change the view.",
  "com.apple.Preview": "Preview. File > Export changes the format or size, cmd+option+g goes to a page.",
  "com.apple.Photos": "Photos. The pictures themselves have no names: search first, then go by the picture.",
  "com.tinyspeck.slackmacgap": "Slack. cmd+k goes to any person or channel by name, cmd+g searches. return sends, shift+return is a new line.",
  "com.hnc.Discord": "Discord. cmd+k goes to any server, channel or person. return sends, shift+return is a new line.",
  "com.microsoft.VSCode": "VS Code. cmd+shift+p runs any command by name, cmd+p opens a file, cmd+shift+f searches the project, ctrl+` shows the terminal.",
  "com.microsoft.Excel": `Excel. ${DRAWN} ctrl+g goes to a cell. Type, then tab goes right and return goes down.`,
  "com.microsoft.Word": "Word. cmd+f finds, and the search field at the top right of the window runs commands by name.",
  "com.spotify.client": "Spotify. cmd+k searches from anywhere, space plays and pauses.",
  "notion.id": "Notion. cmd+k finds any page by name. In a page / adds a block.",
  "com.figma.Desktop": `Figma. ${DRAWN} cmd+k runs any command by name, shift+1 fits everything on screen.`,
};

/** The tip for what is in front, with a key to give it only once by. */
export function tipFor(r: ElementsResult): { key: string; text: string } | undefined {
  const app = r.app?.bundleId;
  if (!isBrowserApp(app)) return app && Object.hasOwn(APPS, app) ? { key: app, text: APPS[app] } : undefined;
  const m = /^https:\/\/([^/?#:]+)([^?#]*)/i.exec(r.browser?.url ?? "");
  if (!m) return undefined;
  const at = `${m[1].toLowerCase().replace(/^www\./, "")}${m[2]}`;
  const key = Object.keys(SITES)
    .filter((k) => at === k || at.startsWith(`${k}/`))
    .sort((a, b) => b.length - a.length)[0];
  return key ? { key, text: SITES[key] } : undefined;
}
