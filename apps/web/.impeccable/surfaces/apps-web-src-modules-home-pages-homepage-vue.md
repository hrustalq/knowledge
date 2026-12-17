---
version: 1
slug: "apps-web-src-modules-home-pages-homepage-vue"
primary_target: "apps/web/src/modules/home/pages/HomePage.vue"
related_targets: ["apps/web/src/modules/home/components/HomeWidget.vue"]
---

# Home · Operate

Authors triage reviews and unread items, reopen recent or starred pages, and arrange a personal grid. Preserve SSR, permissions, keyboard operation and both locales.

## Layout and interaction

The shell shows one Home breadcrumb. The work area gains a second column at 40rem and a third at 61rem. Multiple columns use 15.5rem rows (18rem while editing) with 1rem gaps. Compact occupies one cell, Wide spans two columns and Tall spans two rows. A single column keeps the saved order and lets widget heights follow content up to each size’s limit.

Drag a grip or activate two grips by touch or keyboard to swap positions. Each widget keeps its size. Escape clears the selection. Save applies the draft in this browser for the current user and workspace.

Home shows up to eight activity entries. Below 42rem of feed width, the subject sits beneath the actor and action. Wider feeds give it a separate column. Time stays right-aligned. Document titles open the document. Home rows start at 64px and grow for wrapping actions. The virtualized feed keeps rows at 64px.

## Direction contract

THESIS — Put work waiting for the reader ahead of workspace statistics.
OWN-WORLD — Paper surfaces, narrow rules, ink headings and indigo selection. Keep the existing shell.
STORY — Check reviews, return to a page, or star one for later.
FIRST VIEWPORT — Customize at upper right. Paired review and unread lists span two tracks beside a tall recent list. Stars and shortcuts sit below. A drag grip previews the exchange with an outlined destination. A single column preserves order on phones.
FORM — Personal resizable grid specified in the request, directly extending Home. No open concept draw.
FINISH — unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
