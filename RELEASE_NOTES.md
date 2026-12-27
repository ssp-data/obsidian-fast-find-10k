## What has changed?

A small fix release for Android phones and tablets on Obsidian 1.16. When the search opens with text already filled in, typing replaces that text again instead of being added to the end of it. Search results and ranking are unchanged.

**Highlights**

- **Type straight away after reopening a search.** "Search (resume last)" brings back your previous query, and the first letter you type starts a new one. To edit the previous query instead, tap in the search field or move the cursor with an arrow key, `Home` or `End` before typing. The same applies when the search opens with text selected in the editor. No settings were added.

**Fixes**

- **New text appended to the old query on Android.** Since Obsidian 1.16, the prefilled text lost its selection once the keyboard appeared, so typing `invoice` after a search for `budget` gave `budgetinvoice`. The old query is now replaced, as it was before 1.16.
