import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminForm,
  postAdminMultipart,
} from "../harness/admin";
import { runOutbox } from "../harness/outbox";
import { readHarnessState } from "../harness/state";
import {
  buildZip,
  cleanupOrder,
  docx,
  html,
  pdf,
  validArchive,
} from "./spec09-ticket03-fixtures";

test("Delivery upload shows missing formats, readiness preserves Final Payment gate and failed delivery recovers from Order detail", async () => {
  const state = readHarnessState();
  const control = async (path: string, body: unknown) => {
    const response = await fetch(`${state.telegramApiBaseUrl}${path}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
  };
  const fixedNow = "2027-01-02T09:00:00Z";
  await control("/__control/clock", { now: fixedNow });
  await control("/__control", {
    memberships: { "110404": { status: "member" } },
  });
  await control("/__control/telegram", {
    messageDate: "2027-01-02T10:00:00Z",
  });
  const session = await createManagerSession("delivery-detail-manager-110404");
  const client = new pg.Client({ ...state.database });
  await client.connect();
  let customerId: number | undefined;
  let orderId: number | undefined;
  try {
    customerId = (
      await client.query(
        `INSERT INTO access_customer (telegram_id, display_name)
         VALUES (110404, 'Delivery Customer 110404') RETURNING id::int AS id`,
      )
    ).rows[0].id as number;
    const reference = "delivery-detail-110404";
    orderId = (
      await client.query(
        `INSERT INTO orders_order
           (customer_id, reference, title, researcher_name, state, offering,
            intake_completed, version)
         VALUES ($1, $2, 'Delivery title 110404', 'Researcher', 'accepted',
                 'thesis_proposal', TRUE, 1)
         RETURNING id::int AS id`,
        [customerId, reference],
      )
    ).rows[0].id as number;
    const quoteId = (
      await client.query(
        `INSERT INTO quotes_quote (order_id, option, total, duration)
         VALUES ($1, 'rush', 850, 3) RETURNING id::int AS id`,
        [orderId],
      )
    ).rows[0].id as number;
    await client.query(
      `INSERT INTO payments_paymentobligation (quote_id, kind, amount, status, created_at)
       VALUES ($1, 'deposit', 425, 'paid', now()),
              ($1, 'final_payment', 425, 'unpaid', now())`,
      [quoteId],
    );
    const detailPath = `/admin/orders/order/${orderId}/change/`;
    const uploadPath = `/admin/orders/order/${orderId}/archive/`;
    const detail = await fetchAdminPage(state, detailPath, session);
    expect(detail.status).toBe(200);
    expect(detail.html).toContain(uploadPath);
    const uploadPage = await fetchAdminPage(state, uploadPath, session);
    expect(uploadPage.status).toBe(200);

    const missingSlides = await postAdminMultipart(
      state,
      uploadPath,
      session,
      uploadPage,
      { expected_version: "1", correlation_key: "delivery-missing-110404" },
      {
        field: "archive",
        name: "missing.zip",
        content: buildZip([
          { name: "main.pdf", content: pdf("MAIN") },
          { name: "main.docx", content: docx() },
        ]),
      },
    );
    expect(missingSlides.status).toBe(400);
    expect(missingSlides.html).toContain("slides PDF");
    expect(missingSlides.html).toContain("slides HTML");

    const valid = validArchive("thesis_proposal");
    const uploaded = await postAdminMultipart(
      state,
      uploadPath,
      session,
      await fetchAdminPage(state, uploadPath, session),
      { expected_version: "1", correlation_key: "delivery-archive-110404" },
      { field: "archive", name: "delivery.zip", content: valid },
    );
    expect(uploaded.status, uploaded.html.slice(0, 300)).toBe(302);
    const readyPath = `/admin/orders/order/${orderId}/ready/`;
    const afterUpload = await fetchAdminPage(state, detailPath, session);
    expect(afterUpload.html).toContain(readyPath);
    const readyPage = await fetchAdminPage(state, readyPath, session);
    const ready = await postAdminForm(state, readyPath, session, readyPage, {
      expected_version: "2",
      correlation_key: "delivery-ready-110404",
    });
    expect(ready.status, ready.html.slice(0, 300)).toBe(302);
    expect(
      (
        await client.query(
          "SELECT state, version FROM orders_order WHERE id = $1",
          [orderId],
        )
      ).rows[0],
    ).toEqual({ state: "ready_for_final_payment", version: 2 });
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS count FROM outbox_outboxwork
           WHERE work_type = 'file_release'
             AND payload->>'order_reference' = $1`,
          [reference],
        )
      ).rows[0].count,
    ).toBe(0);

    await client.query(
      `UPDATE orders_order SET state = 'paid_awaiting_delivery' WHERE id = $1`,
      [orderId],
    );
    const archive = (
      await client.query(
        `SELECT reference, version FROM orders_filereference
         WHERE order_id = $1 AND purpose = 'archive'`,
        [orderId],
      )
    ).rows[0];
    const payload = JSON.stringify({
      order_reference: reference,
      telegram_id: 110404,
      document_reference: archive.reference,
    });
    const workId = (
      await client.query(
        `INSERT INTO outbox_outboxwork
           (work_type, status, effect_key, target_version, payload, attempt_count,
            verification_attempt_count, next_retry_at, failure_reason, created_at)
         VALUES ('file_release', 'pending', $1, 2, $2::jsonb, 0, 0, $3, '', $3)
         RETURNING id::int AS id`,
        [`release:${reference}:v2`, payload, fixedNow],
      )
    ).rows[0].id as number;
    await control("/__control/telegram", { mode: "drop_after_act" });
    const worker = await runOutbox(["worker", "--work-id", String(workId)]);
    expect(worker.code, worker.stderr).toBe(0);
    const attemptId = (
      await client.query(
        `SELECT id::int AS id FROM orders_deliveryattempt WHERE order_id = $1`,
        [orderId],
      )
    ).rows[0].id as number;
    const resendPath = `/admin/orders/deliveryattempt/${attemptId}/resend/`;
    const uncertainDetail = await fetchAdminPage(state, detailPath, session);
    expect(uncertainDetail.html).toContain("Delivery attempts");
    expect(uncertainDetail.html).toContain(resendPath);
    expect(uncertainDetail.html).toContain("Controlled resend");

    await control("/__control/telegram", { mode: "success" });
    const resendPage = await fetchAdminPage(state, resendPath, session);
    const recovered = await postAdminForm(
      state,
      resendPath,
      session,
      resendPage,
      {
        correlation_key: "delivery-resend-110404",
        reason: "Recover failed delivery",
      },
    );
    expect(recovered.status, recovered.html.slice(0, 500)).toBe(302);
    const attempts = await client.query(
      `SELECT status, kind, source_attempt_id::int AS source_attempt_id
       FROM orders_deliveryattempt WHERE order_id = $1 ORDER BY id`,
      [orderId],
    );
    expect(attempts.rows).toEqual([
      { status: "uncertain", kind: "initial", source_attempt_id: null },
      { status: "confirmed", kind: "resend", source_attempt_id: attemptId },
    ]);
    const audit = await client.query(
      `SELECT operation, target_type, target_id
       FROM audit_manageraction WHERE correlation_key = $1`,
      ["delivery-resend-110404"],
    );
    expect(audit.rows).toEqual([
      {
        operation: "resend_delivery_attempt",
        target_type: "delivery_attempt",
        target_id: String(attemptId),
      },
    ]);
  } finally {
    if (customerId !== undefined) {
      await client
        .query(
          `DELETE FROM audit_manageraction
           WHERE correlation_key IN (
             'delivery-archive-110404',
             'delivery-ready-110404',
             'delivery-resend-110404'
           )`,
        )
        .catch(() => {});
    }
    if (orderId !== undefined) {
      const reference = (
        await client.query("SELECT reference FROM orders_order WHERE id = $1", [
          orderId,
        ])
      ).rows[0]?.reference as string | undefined;
      await client
        .query("DELETE FROM orders_deliveryattempt WHERE order_id = $1", [
          orderId,
        ])
        .catch(() => {});
      await client
        .query("DELETE FROM orders_deliverysend WHERE order_id = $1", [orderId])
        .catch(() => {});
      await client
        .query(
          `DELETE FROM payments_paymentobligation
           WHERE quote_id IN (
             SELECT id FROM quotes_quote WHERE order_id = $1
           )`,
          [orderId],
        )
        .catch(() => {});
      await client
        .query("DELETE FROM quotes_quote WHERE order_id = $1", [orderId])
        .catch(() => {});
      await cleanupOrder(client, orderId, reference ?? "").catch(() => {});
    }
    if (customerId !== undefined) {
      await client
        .query("DELETE FROM access_customer WHERE id = $1", [customerId])
        .catch(() => {});
    }
    await client.end();
    await control("/__control/clock", { now: null });
  }
}, 90_000);
