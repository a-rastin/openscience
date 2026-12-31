import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import pg from "pg";
import { expect, test } from "vitest";
import {
  createManagerSession,
  fetchAdminPage,
  postAdminMultipart,
} from "../harness/admin";
import { readHarnessState } from "../harness/state";
import {
  buildZip,
  docx,
  pdf,
  type ZipEntrySpec,
} from "./spec09-ticket03-fixtures";

function filesUnder(directory: string): Buffer[] {
  if (!existsSync(directory)) return [];
  const files: Buffer[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...filesUnder(path));
    else if (entry.isFile()) files.push(readFileSync(path));
  }
  return files;
}

function paperEntries(extra: ZipEntrySpec[] | Partial<ZipEntrySpec>[] = []): ZipEntrySpec[] {
  const base: ZipEntrySpec[] = [
    { name: "main.pdf", content: pdf("MAIN") },
    { name: "main.docx", content: docx() },
  ];
  return [
    ...base.map((entry, index) => ({ ...entry, ...(extra[index] ?? {}) })),
    ...extra.slice(base.length),
  ];
}

test("Unsafe archives are rejected and quarantined without creating archives, mirrors or work", async () => {
  const state = readHarnessState();
  const tempRoot = dirname(state.logFile);
  const quarantineRoot = join(tempRoot, "quarantine");
  const sentinel = join(tempRoot, "archive-must-not-run.txt");
  if (existsSync(sentinel)) unlinkSync(sentinel);

  const client = new pg.Client({ ...state.database, database: state.database.name });
  await client.connect();
  try {
    const customer = await client.query(
      `INSERT INTO access_customer (telegram_id, display_name, created_at, wallet_version)
       VALUES (990303, 'مشتری ۹۹۰۳۰۳', NOW(), 0) RETURNING id::int AS id`,
    );
    const order = await client.query(
      `INSERT INTO orders_order
       (customer_id, reference, title, researcher_name, state, offering, version, intake_completed)
       VALUES ($1, 'archive-unsafe-990303', 'Unsafe 990303', '',
               'accepted', 'paper', 1, TRUE)
       RETURNING id::int AS id`,
      [customer.rows[0].id],
    );
    const orderId = order.rows[0].id as number;
    const session = await createManagerSession("archive-unsafe-manager-990303");
    const path = `/admin/orders/order/${orderId}/archive/`;
    const page = await fetchAdminPage(state, path, session);
    expect(page.status).toBe(200);

    const cases: Array<{ name: string; content: Buffer }> = [
      {
        name: "excessive-expansion",
        content: buildZip([
          ...paperEntries(),
          {
            name: "bomb.txt",
            content: Buffer.alloc(100_000_001, 0x61),
            method: 8,
          },
        ]),
      },
      {
        name: "absolute-path",
        content: buildZip([
          ...paperEntries(),
          { name: "/absolute.pdf", content: pdf("ABS") },
        ]),
      },
      {
        name: "parent-path",
        content: buildZip([
          ...paperEntries(),
          { name: "nested/../../escape.pdf", content: pdf("ESC") },
        ]),
      },
      {
        name: "link-entry",
        content: buildZip([
          ...paperEntries(),
          {
            name: "link.pdf",
            content: "main.pdf",
            externalAttr: (0o120777 << 16) >>> 0,
          },
        ]),
      },
      {
        name: "duplicate-name",
        content: buildZip([
          ...paperEntries(),
          { name: "main.pdf", content: pdf("SECOND") },
        ]),
      },
      {
        name: "encrypted-entry",
        content: buildZip([
          ...paperEntries([{ flags: 1 }, {}]),
        ]),
      },
      {
        name: "unreadable-entry",
        content: buildZip([
          ...paperEntries([{ corruptCrc: true }, {}]),
        ]),
      },
      {
        name: "disguised-zip",
        content: pdf("NOT A ZIP"),
      },
      {
        name: "misleading-pdf",
        content: buildZip([
          ...paperEntries([
            { content: Buffer.from("MZ\x90\x00executable") },
          ]),
        ]),
      },
      {
        name: "misleading-docx",
        content: buildZip([
          ...paperEntries([
            {},
            {
              content: buildZip([
                { name: "[Content_Types].xml", content: Buffer.from("<Types/>") },
                { name: "xl/workbook.xml", content: Buffer.from("<workbook/>") },
              ]),
            },
          ]),
        ]),
      },
      {
        name: "executable-entry",
        content: buildZip([
          ...paperEntries(),
          {
            name: "install.sh",
            content: Buffer.from(`#!/bin/sh\ntouch "${sentinel.replace(/\\/g, "/")}"\n`),
          },
        ]),
      },
    ];

    for (const item of cases) {
      const rejected = await postAdminMultipart(
        state,
        path,
        session,
        page,
        {
          expected_version: "1",
          correlation_key: `unsafe-990303-${item.name}`,
        },
        { field: "archive", name: "delivery.zip", content: item.content },
      );
      expect(rejected.status, item.name).toBe(400);
      expect(rejected.html).not.toContain(state.privateDocumentRoot);
    }

    expect(existsSync(sentinel)).toBe(false);
    const sideEffects = await client.query(
      `SELECT
         (SELECT count(*)::int FROM orders_filereference WHERE order_id = $1) AS archives,
         (SELECT count(*)::int FROM orders_documentmirror m
          JOIN orders_filereference f ON f.id = m.file_reference_id
          WHERE f.order_id = $1) AS mirrors,
         (SELECT count(*)::int FROM outbox_outboxwork
          WHERE payload->>'order_reference' = $2) AS works,
         (SELECT count(*)::int FROM audit_manageraction
          WHERE target_type = 'order' AND target_id = $3) AS audits,
         (SELECT count(*)::int FROM orders_filereference) AS all_files`,
      [orderId, "archive-unsafe-990303", String(orderId)],
    );
    expect(sideEffects.rows).toEqual([
      { archives: 0, mirrors: 0, works: 0, audits: 0, all_files: 0 },
    ]);
    const quarantined = filesUnder(quarantineRoot);
    for (const item of cases) {
      expect(
        quarantined.some((content) => content.equals(item.content)),
        item.name,
      ).toBe(true);
    }
    await client.query(
      "DELETE FROM orders_order WHERE id = $1",
      [orderId],
    );
  } finally {
    await client.end();
  }
}, 180_000);
