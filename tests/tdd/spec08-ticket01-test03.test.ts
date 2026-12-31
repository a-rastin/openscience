import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import { createManagerSession, fetchAdminPage } from "../harness/admin";
import { readHarnessState } from "../harness/state";
import { seedReviewOrder } from "./spec08-ticket01-fixtures";

test("Manager review shows the applicable thesis evidence and audits each authorized source download", async () => {
  const state = readHarnessState();
  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const withoutFindings = await seedReviewOrder(client, state, "980301", "consent", 425, "thesis");
    const withFindings = await seedReviewOrder(client, state, "980302", "findings", 425, "thesis");
    await withoutFindings.checkout();
    await withFindings.checkout();
    const privateRoot = join(dirname(state.logFile), "private-documents");
    mkdirSync(privateRoot, { recursive: true });

    const file = async (
      order: typeof withFindings,
      reference: string,
      purpose: string,
      content: string,
    ) => {
      const storagePath = join(privateRoot, reference);
      writeFileSync(storagePath, content);
      const result = await client.query(
        `INSERT INTO orders_filereference (order_id, reference, purpose, storage_path)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [order.orderId, reference, purpose, storagePath],
      );
      return { id: result.rows[0].id, storagePath };
    };
    const draft = async (order: typeof withFindings, answers: Record<string, string>) => {
      const result = await client.query(
        `INSERT INTO orders_intakedraft
           (customer_id, order_id, reference, offering, current_step, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'thesis', 'completed', 'completed', now(), now()) RETURNING id`,
        [order.customerId, order.orderId, `draft-${order.reference}`],
      );
      await client.query(
        `INSERT INTO orders_intakeanswer (draft_id, field, value)
         SELECT $1, key, value FROM jsonb_each($2::jsonb)`,
        [result.rows[0].id, JSON.stringify(answers)],
      );
    };

    const wording = "اجازه داده‌های سنتتیک با عبارت <پذیرفته‌شده>";
    const time = "2026-10-13T14:15:16+00:00";
    await client.query(
      `INSERT INTO orders_syntheticdataconsent (order_id, customer_id, wording, wording_version, accepted_at)
       VALUES ($1, $2, $3, 17, $4)`,
      [withoutFindings.orderId, withoutFindings.customerId, wording, time],
    );
    await file(withoutFindings, "review-proposal-consent", "proposal", "Proposal without findings");
    const content = "Findings for this thesis";
    const findings = await file(withFindings, "review-findings-latest", "findings_file", content);
    const old = await file(withFindings, "review-findings-old", "findings_file", "Superseded findings");
    await file(withFindings, "review-proposal-findings", "proposal", "Proposal with findings");
    await draft(withoutFindings, {
      proposal: "review-proposal-consent", findings: "no", data: "no", consent: "yes",
    });
    await draft(withFindings, {
      proposal: "review-proposal-findings", findings: "yes", findings_file: "review-findings-latest",
    });

    const manager = "review-evidence-manager";
    const session = await createManagerSession(manager);
    const orderPath = (id: number) => `/admin/orders/order/${id}/change/`;
    const documentPath = (orderId: number, id: number) => `/admin/orders/order/${orderId}/documents/${id}/`;

    const consentPage = await fetchAdminPage(state, orderPath(withoutFindings.orderId), session);
    expect(consentPage.status).toBe(200);
    expect(consentPage.html.includes("اجازه داده‌های سنتتیک با عبارت &lt;پذیرفته‌شده&gt;")).toBe(true);
    expect(consentPage.html).toContain("Version 17");
    expect(consentPage.html).toContain("980301 - Customer 980301");
    expect(consentPage.html).toContain(time);

    const findingsPage = await fetchAdminPage(state, orderPath(withFindings.orderId), session);
    expect(findingsPage.status).toBe(200);
    const path = documentPath(withFindings.orderId, findings.id);
    expect(findingsPage.html).toContain(`href="${path}"`);
    expect(findingsPage.html).not.toContain(documentPath(withFindings.orderId, old.id));
    expect(findingsPage.html).not.toContain("Version 17");
    expect(findingsPage.html).not.toContain(wording);
    expect(findingsPage.html).not.toContain(findings.storagePath);
    expect(findingsPage.html).not.toContain("review-findings-latest");

    expect((await fetchAdminPage(state, path)).status).toBe(302);
    const staffName = "review-evidence-unprivileged";
    const staff = await createManagerSession(staffName);
    await client.query("UPDATE auth_user SET is_superuser = FALSE WHERE username = $1", [staffName]);
    expect((await fetchAdminPage(state, "/admin/orders/order/", staff)).status).toBe(403);
    expect((await fetchAdminPage(state, path, staff)).status).toBe(403);
    expect((await fetchAdminPage(state, documentPath(withoutFindings.orderId, findings.id), session)).status).toBe(404);
    expect((await fetchAdminPage(state, documentPath(withFindings.orderId, old.id), session)).status).toBe(404);

    const download = await fetch(`${state.baseUrl}${path}`, { headers: { Cookie: `sessionid=${session}` } });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(await download.text()).toBe(content);
    const audit = await client.query(
      `SELECT u.username, a.target_type, a.target_id, a.operation, a.before, a.after
       FROM audit_manageraction a JOIN auth_user u ON u.id = a.manager_id
       WHERE a.operation = 'download_order_document' AND u.username IN ($1, $2)`,
      [manager, staffName],
    );
    expect(audit.rows).toEqual([{
      username: manager,
      target_type: "file_reference",
      target_id: String(findings.id),
      operation: "download_order_document",
      before: {},
      after: { order_reference: withFindings.reference },
    }]);
    await client.query("UPDATE orders_order SET state = 'accepted' WHERE id = $1", [withFindings.orderId]);
    expect((await fetchAdminPage(state, path, session)).status).toBe(404);
  } finally {
    await client.end();
  }
}, 30_000);
