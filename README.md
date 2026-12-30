# QueryKite

**[Open the live demo](https://bhaveet007.github.io/querykite/)**. It runs in your browser, with sample data and no sign-up.

Ask-your-data analytics for a startup without a data team. Type a question in plain English and get a chart, the SQL behind it, the plan the engine chose, and a word-by-word account of how the question was read.

The data is about 400,000 orders from **Harbour & Fen, a fictional shop**. They are generated from a seed when the page opens, so every visitor sees the same shop.

Built by [Bhaveet Kumar](https://bhaveet007.github.io), Principal Software Engineer.

## What you can do

- **Ask.** "Top 3 products in each region by profit", "Why did orders in Germany fall on 17 November?". Click any part of a chart to go deeper, or change any part of the question with the controls above it. A word with more than one meaning gets a choice, not a guess.
- **Board.** Seven charts that filter each other. Drag across the scale bar to choose months. Tiles can be moved (by mouse, touch or arrow keys), resized, removed and added from questions.
- **Live orders.** Up to 10,000 a second, with a few refunds of earlier orders among them. Stored totals are adjusted, not recounted.
- **Alerts.** Unusual days, with the range that would have been normal and what drove the change. You can break a checkout and see whether it is noticed.
- **SQL.** The same engine by hand, with the plan, and a way to force the slower routes.
- **Data.** How each column is stored, and CSV import with a report on what was wrong with the file.

Three roles change what is allowed, and the core enforces it: a founder, an analyst (can also switch stored totals off) and a regional manager (one region, no cost prices).

## How it fits together

```
                 web/  React, charts drawn as SVG
                   │   call(method, input, token) + events
        ┌──────────┴───────────┐
   Web Worker               HTTP + server-sent events
   web/src/worker.ts        server/http.ts
   IndexedDB                JSON file
        └──────────┬───────────┘
                   │
                 core/  no browser or Node imports
   ┌───────────────┴──────────────────────────────────────┐
   │ service.ts   methods, sessions, roles, live orders   │
   │ semantic/    question → typed request → SQL tree     │
   │ insight.ts   drivers of a change, alerts             │
   │ boards.ts    tiles and cross-filters                 │
   │ sql/         parser and printer                      │
   │ engine/      columns, scans, joins, views, cache     │
   │ data/        seeded shop, CSV reader                 │
   └──────────────────────────────────────────────────────┘
```

The hosted demo is static files. It runs `core/` in a Web Worker, and boards, imported files and seen alerts go to IndexedDB. `server/` runs the same `core/` behind HTTP. One contract test runs against both the core and the HTTP server.

## Prices and places

The browser demo starts in the visitor's own country and currency, out of 244 countries and territories. It reads the browser's time zone, then its language, so it needs no permission and sends nothing to a lookup service. The sign-in page has a list to pick another country. The sample shop also moves to the visitor's part of the world: its 19 countries, regions and map change, and the visitor's own country is always one of them.

Amounts are sample prices rounded to a sensible size for each currency, not live exchange rates. The table is in `core/region.ts`.

## Run it

Node 24 or later.

```
npm install
npm run dev        # the site, engine in a Web Worker
npm run build      # type check, then static files in web/dist
npm test
npm run bench
npm run server     # HTTP API on port 8787; PORT, DATA_FILE and ORIGIN are optional
```

To point the site at the server, start it with `ORIGIN` set to the site's address and build with `VITE_API_URL=http://localhost:8787`. The hosted content security policy in `firebase.json` only allows same-origin calls, so add the API's address there if you host the two apart.

## The engine

**Storage.** Each column is split into blocks of 8,192 rows. A block is kept as runs of repeats, or as 1, 2 or 4 byte offsets from its smallest value, whichever is smallest. Text is a shared word list plus codes. Each block keeps its smallest and largest value, so many are skipped without being read.

**Queries.** SQL is parsed, bound to types and planned. Filters run over whole blocks and reorder themselves by how much they remove. Grouping uses a direct array when there are few possible keys and a hash table otherwise. A sort with a small limit remembers the worst row still in and turns away anything past it.

**Choosing a route.** For each query the planner lists the base table and every stored total that could answer it, estimates the cost of each from a sample, and picks the cheapest. Routes that can't be used are listed with the reason. All of it is on the Plan tab.

**Stored totals.** Three materialised views are kept current by adding new rows and taking out the old version of changed ones.

**Cache.** An answer is dropped only if a changed row could have matched its filters. Roles never share cached answers.

**Access.** The region rule is added underneath every scan after parsing, so no query can be written around it. Hidden columns do not exist for a role that may not see them.

### SQL that works

`SELECT`, `DISTINCT`, `WITH`, `JOIN`, `LEFT JOIN`, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT`, `OFFSET`, subqueries in `FROM`, `CASE`, `CAST`, `IN`, `BETWEEN`, `LIKE`, `IS NULL`, date functions, `SUM` `COUNT` `AVG` `MIN` `MAX`, `COUNT(DISTINCT …)`, and windows with `ROW_NUMBER`, `RANK`, `DENSE_RANK`, `LAG`, `LEAD`, `FIRST_VALUE` and running totals.

Not supported: `UNION`, subqueries inside `WHERE`, `RIGHT` and `FULL` joins, and anything that writes. As in SQLite, `LIKE` ignores case and dividing by zero gives `NULL`.

## Reading questions

This is **a word list and grammar rules, not a language model**. It knows measures, groupings, values, periods, comparisons, rankings and spelling slips for this data. A question becomes a small typed request, and that becomes a SQL tree. Nothing is pasted into SQL text. The trade-off is plain: it can't follow free-form phrasing, but it always shows how it read each word and says when it can't.

## Speed

Measured with `npm run bench` on a 13th Gen Intel i5-13420H, Node 26.15.1, 401,036 orders, one thread, cache off. Median of 31 runs.

| Question | From the orders table | Route the engine chose |
| --- | ---: | ---: |
| Revenue by country | 5.7 ms | 0.7 ms |
| Revenue by month and category | 13.1 ms | 1.0 ms |
| Last 30 days by channel | 0.4 ms | 0.2 ms |
| Refund rate by brand (join) | 10.3 ms | 1.2 ms |
| Orders by weekday and hour | 17.8 ms | 17.8 ms |
| Different customers by region | 14.7 ms | 14.7 ms |
| 20 largest orders | 4.1 ms | 5.6 ms |

Where both columns use the same route, the difference is noise. Generating and packing the shop took 441 ms, and orders take 11.4 MB. Keeping all three stored totals current for 1,000 new orders took 1.0 ms, against 214 ms to rebuild them. Times in the site are measured on the visitor's own device.

## Tests

24 tests, run with `npm test`:

- 1,500 seeded random queries are compared with SQLite (Node's built-in module), and each is also run by every other route the planner could have taken.
- 200 seeded random requests go through the question compiler and are compared with SQLite.
- 500 random queries under a regional role must equal a database that holds only that region.
- Stored totals and cached answers are checked against fresh ones while orders arrive and change.
- Alerts must find the planted incidents and stay quiet on six shops without any. Every outage offered on the Alerts page must be noticed.
- CSV quoting, type detection and the quality report, and the API contract over both transports.

The tests were themselves checked by breaking the core on purpose: a block-skipping bound off by one, refunds added instead of taken out, and a missing region rule on one table. The last one got through at first, so a test was added for it.

## Decisions and limits

- **One thread, in memory.** Simple, and fast enough at this size. Imports stop at 300,000 rows and live orders at 600,000 per visit.
- **Live orders last until reload** in the browser. They are not written to IndexedDB.
- **Year-on-year questions read the orders table**, because stored totals can't yet answer conditional sums.
- **Alerts compare weekdays with the five weeks before.** They don't know about holidays, and slices selling fewer than about 15 orders a day are too noisy to judge.
- **Storage figures and plan row counts describe the whole table**, so a regional manager can see how many orders the shop has in total, but none of their contents.
- **Roles in the demo are open to everyone** so visitors can compare them. The server issues a session for any role in the same way; put real sign-in in front of it before using it for real data.
- **CSV contents never go into a link**, and links are checked field by field when opened.

Tested on Windows 11 with Node 26 and in Chrome at 360, 768 and 1440 px, light and dark. The server build was tried with the site pointed at it. Other browsers have not been tested.
