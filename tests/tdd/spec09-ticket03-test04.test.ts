import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminMultipart,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { buildZip, docx, html, pdf, validArchive } from "./spec09-ticket03-fixtures";

const OFFERINGS = [
  "thesis_proposal",
  "research_proposal",
  "proposal_editing",
  "thesis",
  "thesis_editing",
  "paper",
] as const;
const SLIDE_OFFERINGS = new Set(OFFERINGS.filter((item) => item !== "paper"));

test("All six offerings require main PDF and DOCX, slide offerings require separate PDF and HTML slides, and paper accepts just its two files", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES (990304, 'مشتری ۹۹۰۳۰۴', NOW(), 0) RETURNING id::int AS id`,
    );
    const customerId = customer.rows[0].id as number;
    const session = await createManagerSession("archive-format-manager-990304");

    for (const offering of OFFERINGS) {
      const reference = `archive-format-${offering}-990304`;
      const order = await client.query(
        `INSERT INTO orders_order
         (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
         VALUES ($1, $2, $2, '', 'accepted', $3, 1, TRUE)
         RETURNING id::int AS id`,
        [customerId, reference, offering],
      );
      const orderId = order.rows[0].id as number;
      const path = `/admin/orders/order/${orderId}/archive/`;
      const page = await fetchAdminPage(state, path, session);
      expect(page.status).toBe(200);
      const slides = SLIDE_OFFERINGS.has(offering);

      const cases: Array<{ name: string; content: Buffer }> = [
        {
          name: "missing-main-pdf",
          content: buildZip(
            slides
              ? [
                  { name: "main.docx", content: docx() },
                  { name: "slides.pdf", content: pdf("SLIDES") },
                  { name: "slides.html", content: html() },
                ]
              : [{ name: "main.docx", content: docx() }],
          ),
        },
        {
          name: "missing-docx",
          content: buildZip(
            slides
              ? [
                  { name: "main.pdf", content: pdf("MAIN") },
                  { name: "slides.pdf", content: pdf("SLIDES") },
                  { name: "slides.html", content: html() },
                ]
              : [{ name: "main.pdf", content: pdf("MAIN") }],
          ),
        },
      ];
      if (slides) {
        cases.push(
          {
            name: "missing-slides-pdf",
            content: buildZip([
              { name: "main.pdf", content: pdf("MAIN") },
              { name: "main.docx", content: docx() },
              { name: "slides.html", content: html() },
            ]),
          },
          {
            name: "missing-slides-html",
            content: buildZip([
              { name: "main.pdf", content: pdf("MAIN") },
              { name: "main.docx", content: docx() },
              { name: "slides.pdf", content: pdf("SLIDES") },
            ]),
          },
          {
            name: "reused-main-pdf-as-slides",
            content: buildZip([
              { name: "main.pdf", content: pdf("MAIN") },
              { name: "main.docx", content: docx() },
              { name: "slides.pdf", content: pdf("MAIN") },
              { name: "slides.html", content: html() },
            ]),
          },
        );
      }

      for (const item of cases) {
        const rejected = await postAdminMultipart(
          state,
          path,
          session,
          page,
          {
            expected_version: "1",
            correlation_key: `format-${offering}-${item.name}-990304`,
          },
          { field: "archive", name: "delivery.zip", content: item.content },
        );
        expect(rejected.status, `${offering} ${item.name}`).toBe(400);
      }
      const beforeAccept = await client.query(
        `SELECT count(*)::int AS archives FROM orders_filereference
         WHERE order_id = $1 AND purpose = 'archive'`,
        [orderId],
      );
      expect(beforeAccept.rows).toEqual([{ archives: 0 }]);

      const archive =
        offering === "paper" ? validArchive("paper") : validArchive(offering);
      const accepted = await postAdminMultipart(
        state,
        path,
        session,
        page,
        {
          expected_version: "1",
          correlation_key: `format-${offering}-accept-990304`,
        },
        { field: "archive", name: "delivery.zip", content: archive },
      );
      expect(accepted.status, `${offering} ${accepted.html.slice(0, 300)}`).toBe(302);
      const stored = await client.query(
        `SELECT f.purpose, f.version, f.available, o.version AS order_version
         FROM orders_filereference f JOIN orders_order o ON o.id = f.order_id
         WHERE f.order_id = $1 AND f.purpose = 'archive'`,
        [orderId],
      );
      expect(stored.rows).toEqual([
        { purpose: "archive", version: 2, available: true, order_version: 2 },
      ]);

      await client.query(
        "DELETE FROM outbox_outboxwork WHERE payload->>'order_reference' = $1",
        [reference],
      );
      await client.query("DELETE FROM orders_order WHERE id = $1", [orderId]);
      await client.query(
        "DELETE FROM audit_manageraction WHERE target_id = $1 AND target_type = 'order'",
        [String(orderId)],
      );
    }
  } finally {
    await client.end();
  }
}, 120_000);
